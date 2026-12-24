// Client-shaped tests for firestore.rules and storage.rules; mirrors lib/.
// Set RULES_DIR to run the same tests against another copy of the rules.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, test } from 'node:test';
import {
  assertFails, assertSucceeds, initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection, deleteDoc, deleteField, doc, documentId, getCountFromServer,
  getDoc, getDocs, increment, limit, orderBy, query, runTransaction,
  serverTimestamp, setDoc, updateDoc, where, writeBatch,
} from 'firebase/firestore';
import { deleteObject, getBytes, listAll, ref, uploadBytes } from 'firebase/storage';

const dir = process.env.RULES_DIR ?? fileURLToPath(new URL('..', import.meta.url));
const rules = (f) => readFileSync(`${dir.replace(/[\\/]$/, '')}/${f}`, 'utf8');

let env;
before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-campustrade',
    firestore: { rules: rules('firestore.rules'), host: '127.0.0.1', port: 8080 },
    storage: { rules: rules('storage.rules'), host: '127.0.0.1', port: 9199 },
  });
});
after(() => env.cleanup());
beforeEach(async () => {
  await env.clearFirestore();
  await env.clearStorage();
});

const S = 'seller1', B = 'buyer1', X = 'outsider1', ITEM = 'item1', PRICE = 40;
const roomOf = (buyer = B, item = ITEM) => [item, buyer, S].sort().join('_');
const R = roomOf();
const db = (u) => (u ? env.authenticatedContext(u) : env.unauthenticatedContext()).firestore();
const st = (u) => (u ? env.authenticatedContext(u) : env.unauthenticatedContext()).storage();
const ok = assertSucceeds, no = assertFails;
const admin = (fn) => env.withSecurityRulesDisabled((c) => fn(c.firestore()));
const put = (path, data) => admin((d) => setDoc(doc(d, path), data));
const now = () => new Date();

// ---- documents exactly as the models serialise them ----
const userDoc = (uid) => ({
  uid, name: uid, studentId: uid, phone: '0', email: `${uid}@student.uthm.edu.my`,
  bio: '', profileImage: 'x', fcmToken: '', trustScore: 0.0, completedTransactions: 0,
  rating: 0.0, subscriptionTier: 'free', activeListingCount: 0, totalTransactions: 0,
  cancelledTransactions: 0, totalReviews: 0, createdAt: serverTimestamp(),
});
const itemDoc = (over = {}) => ({
  sellerId: S, sellerName: S, sellerImage: '', sellerStudentId: S, sellerIsPremium: false,
  title: 'Book', description: 'd', price: 50, category: 'Textbooks', condition: 'Good',
  meetupLocation: 'Library', meetupLatitude: 0, meetupLongitude: 0, thumbnail: '',
  images: [], status: 'available', createdAt: now(), isFeatured: false, isBoosted: false,
  ...over,
});
const roomDoc = (buyer = B) => ({
  roomId: roomOf(buyer), itemId: ITEM, itemTitle: 'Book', itemThumbnail: '', buyerId: buyer,
  sellerId: S, participantIds: [buyer, S], lastMessage: 'Chat started',
  lastMessageType: 'system', updatedAt: now(), unreadCounts: { [buyer]: 0, [S]: 0 },
});
const offerDoc = (id, buyer = B, over = {}) => ({
  id, roomId: roomOf(buyer), itemId: ITEM, buyerId: buyer, sellerId: S, price: PRICE,
  status: 'pending', createdAt: now(), updatedAt: now(), ...over,
});
const msgDoc = (id, senderId, over = {}) => ({
  id, senderId, type: 'text', text: 'hi', createdAt: now(), ...over,
});
const txDoc = (id, over = {}) => ({
  transactionId: id, itemId: ITEM, itemTitle: 'Book', buyerId: B, sellerId: S,
  participants: [B, S], offerPrice: PRICE, finalPrice: PRICE, platformFee: PRICE * 0.05,
  meetupLocation: '', meetupLatitude: 0, meetupLongitude: 0, status: 'accepted',
  createdAt: now(), updatedAt: now(), buyerMeetupConfirmed: false,
  sellerMeetupConfirmed: false, receiptUploaded: false, paymentVerified: false, ...over,
});
const note = (id, userId, over = {}) => ({
  notificationId: id, id, userId, title: 't', body: 'b', type: 'message', relatedId: R,
  relatedType: 'chatRoom', route: 'chat', createdAt: now(), isRead: false, ...over,
});

async function market({ offer = true, tx } = {}) {
  await admin(async (d) => {
    for (const u of [S, B, X]) await setDoc(doc(d, 'users', u), userDoc(u));
    await setDoc(doc(d, 'items', ITEM), itemDoc(tx ? { status: 'sold' } : {}));
    await setDoc(doc(d, 'chatRooms', R), roomDoc());
    if (offer) {
      await setDoc(doc(d, 'offers', 'o1'), offerDoc('o1', B, tx ? { status: 'accepted' } : {}));
      await setDoc(doc(d, `chatRooms/${R}/messages`, 'm1'),
        msgDoc('m1', B, { type: 'offer', offerId: 'o1', offerStatus: 'pending', itemId: ITEM }));
    }
    if (tx) await setDoc(doc(d, 'transactions', 'o1'), txDoc('o1', tx));
    await setDoc(doc(d, 'notifications', 'n1'), note('n1', B));
    await setDoc(doc(d, 'config', 'app'), { categories: ['a'] });
  });
}

// ---- client operations ----
// ChatService.sendMessage: message set + literal dotted unread key via merge.
async function send(uid, room, over = {}) {
  const d = db(uid);
  const msg = doc(collection(d, `chatRooms/${room}/messages`));
  const roomRef = doc(d, 'chatRooms', room);
  const parts = (await getDoc(roomRef)).data()?.participantIds ?? [];
  const b = writeBatch(d);
  const m = msgDoc(msg.id, uid, over);
  b.set(msg, m);
  const upd = {
    lastMessage: m.text, lastMessageType: m.type, lastSenderId: uid, updatedAt: serverTimestamp(),
  };
  for (const p of parts) if (p !== uid) upd[`unreadCounts.${p}`] = increment(1);
  if (m.offerId) upd.latestOfferId = m.offerId;
  b.set(roomRef, upd, { merge: true });
  return b.commit();
}

// TransactionService.acceptOfferAndCreateTransaction
async function accept(uid = S) {
  const d = db(uid);
  const offer = (await getDoc(doc(d, 'offers', 'o1'))).data();
  await getDoc(doc(d, 'items', ITEM));
  const msgs = await getDocs(query(collection(d, `chatRooms/${R}/messages`),
    where('offerId', '==', 'o1'), limit(1)));
  const pending = await getDocs(query(collection(d, 'offers'), where('itemId', '==', ITEM),
    where('status', '==', 'pending'), where('sellerId', '==', uid)));
  const others = [];
  for (const o of pending.docs.filter((o) => o.id !== 'o1')) {
    const m = await getDocs(query(collection(d, `chatRooms/${o.data().roomId}/messages`),
      where('offerId', '==', o.id), limit(1)));
    others.push({ o, m: m.docs[0] });
  }
  const b = writeBatch(d);
  b.update(doc(d, 'offers', 'o1'), { status: 'accepted', updatedAt: serverTimestamp() });
  b.set(doc(d, 'transactions', 'o1'), txDoc('o1', { sellerId: uid, participants: [offer.buyerId, uid] }));
  b.update(doc(d, 'items', ITEM), { status: 'sold' });
  if (msgs.docs[0]) b.update(msgs.docs[0].ref, { offerStatus: 'accepted' });
  const sys = doc(collection(d, `chatRooms/${R}/messages`));
  b.set(sys, msgDoc(sys.id, uid, { type: 'system', text: 'Offer accepted' }));
  b.update(doc(d, 'chatRooms', R), {
    transactionId: 'o1', lastMessage: 'Offer accepted', lastMessageType: 'system',
    lastSenderId: uid, updatedAt: serverTimestamp(),
  });
  await b.commit();
  for (const { o, m } of others) {
    const r = writeBatch(d);
    r.update(o.ref, { status: 'rejected', updatedAt: serverTimestamp() });
    if (m) r.update(m.ref, { offerStatus: 'rejected' });
    const room = o.data().roomId;
    const msg = doc(collection(d, `chatRooms/${room}/messages`));
    r.set(msg, msgDoc(msg.id, uid, { type: 'system', text: 'Offer rejected' }));
    r.update(doc(d, 'chatRooms', room), {
      lastMessage: 'Offer rejected', lastMessageType: 'system', lastSenderId: uid,
      updatedAt: serverTimestamp(),
    });
    await r.commit();
    await setDoc(doc(collection(d, 'notifications')), note('x', o.data().buyerId, {
      type: 'offer_rejected', route: 'transaction', relatedType: 'transaction', relatedId: o.id,
    }));
  }
}

// TransactionService.syncTransactionState
function sync(uid, status, extra = {}) {
  const d = db(uid);
  const b = writeBatch(d);
  b.update(doc(d, 'transactions', 'o1'), { status, updatedAt: serverTimestamp(), ...extra });
  if (status === 'completed') b.update(doc(d, 'items', ITEM), { status, transactionId: 'o1' });
  if (status === 'cancelled') {
    b.update(doc(d, 'items', ITEM), { status: 'available', transactionId: 'o1' });
  }
  b.update(doc(d, 'chatRooms', R), {
    transactionId: status === 'cancelled' ? deleteField() : 'o1', updatedAt: serverTimestamp(),
  });
  return b.commit();
}
const cancel = (u) => sync(u, 'cancelled', { cancelledBy: u, cancelledReason: 'r' });
const complete = (u) => sync(u, 'completed', { completedAt: serverTimestamp() });
const txUpd = (u, data) => updateDoc(doc(db(u), 'transactions', 'o1'),
  { ...data, updatedAt: serverTimestamp() });
const suggest = (u) => txUpd(u, {
  meetupLocation: 'Library', meetupLatitude: 1.85, meetupLongitude: 103.08,
  buyerMeetupConfirmed: u === B, sellerMeetupConfirmed: u !== B,
});
const confirm = (u, d = db(u)) => runTransaction(d, async (t) => {
  const r = doc(d, 'transactions', 'o1');
  const x = (await t.get(r)).data();
  const buyer = u === x.buyerId || x.buyerMeetupConfirmed;
  const seller = u !== x.buyerId || x.sellerMeetupConfirmed;
  t.update(r, {
    buyerMeetupConfirmed: buyer, sellerMeetupConfirmed: seller,
    ...(buyer && seller ? { status: 'meetup_pending' } : {}), updatedAt: serverTimestamp(),
  });
});
const review = (u, reviewee, over = {}) => setDoc(doc(db(u), 'reviews', `o1_${u}`), {
  transactionId: 'o1', reviewerId: u, revieweeId: reviewee, rating: 5, comment: '',
  createdAt: serverTimestamp(), ...over,
});
const upload = (u, path, { bytes = 10, type = 'image/jpeg' } = {}) =>
  uploadBytes(ref(st(u), path), new Uint8Array(bytes), { contentType: type });
const seedFile = (path) => env.withSecurityRulesDisabled((c) =>
  uploadBytes(ref(c.storage(), path), new Uint8Array(1), { contentType: 'image/jpeg' }));

// ================= allowed flows =================
test('flow: register, login merge, profile, fcm, premium', async () => {
  const me = doc(db(B), 'users', B);
  await ok(setDoc(me, userDoc(B)));
  await ok(getDoc(me));
  await ok(setDoc(me, { profileImage: 'y', bio: 'b', fcmToken: 't', fcmUpdatedAt: serverTimestamp() }, { merge: true }));
  await ok(updateDoc(me, { name: 'n' }));
  await ok(updateDoc(me, { fcmToken: deleteField(), fcmUpdatedAt: serverTimestamp() }));
  await ok(updateDoc(me, { subscriptionTier: 'premium', premiumActive: true, premiumExpiryDate: now(), updatedAt: serverTimestamp() }));
  await ok(updateDoc(me, { subscriptionTier: 'free', premiumActive: false, premiumExpiryDate: deleteField(), updatedAt: serverTimestamp() }));
  await ok(getDocs(query(collection(db(B), 'users'), where(documentId(), 'in', [B, S]))));
  await ok(getDoc(doc(db(B), 'config', 'app')));
});

test('flow: list item, browse, own queries, delete', async () => {
  await market({ offer: false });
  const d = db(S), items = collection(d, 'items');
  await ok(upload(S, 'items/new1/img_0.jpg'));
  await ok(setDoc(doc(d, 'items', 'new1'), itemDoc()));
  await ok(upload(S, 'items/new1/img_0.jpg'));
  await ok(getDocs(query(collection(db(B), 'items'), where('status', '==', 'available'), orderBy('createdAt', 'desc'), limit(15))));
  await ok(getCountFromServer(query(items, where('sellerId', '==', S), where('status', '==', 'available'))));
  await ok(getDocs(query(items, where('sellerId', '==', S), limit(50))));
  await ok(listAll(ref(st(S), 'items/new1')));
  await ok(deleteObject(ref(st(S), 'items/new1/img_0.jpg')));
  await ok(deleteDoc(doc(d, 'items', 'new1')));
});

test('flow: open chat, message, notify, offer, list chats', async () => {
  await admin(async (d) => {
    for (const u of [S, B]) await setDoc(doc(d, 'users', u), userDoc(u));
    await setDoc(doc(d, 'items', ITEM), itemDoc());
  });
  const d = db(B), room = doc(d, 'chatRooms', R);
  await ok(getDoc(room));
  await ok(setDoc(room, roomDoc()));
  await ok(updateDoc(room, { itemTitle: 'Book', itemThumbnail: '' }));
  await ok(send(B, R));
  await ok(send(S, R));
  await ok(setDoc(doc(d, 'notifications', 'a'), note('a', S)));
  await ok(setDoc(doc(d, 'offers', 'o1'), offerDoc('o1')));
  await ok(send(B, R, { type: 'offer', text: 'RM', offerId: 'o1', offerPrice: PRICE, offerStatus: 'pending', itemId: ITEM }));
  await ok(setDoc(doc(d, 'notifications', 'b'), note('b', S, { type: 'offer', relatedType: 'offer' })));
  await ok(getDoc(doc(d, 'offers', R)));
  await ok(getDocs(query(collection(d, `chatRooms/${R}/messages`), orderBy('createdAt', 'desc'), limit(50))));
  for (const [u, f] of [[B, 'buyerId'], [S, 'sellerId']]) {
    await ok(getDocs(query(collection(db(u), 'chatRooms'), where(f, '==', u))));
    await ok(getDocs(query(collection(db(u), 'chatRooms'), where('participantIds', 'array-contains', u), limit(30))));
  }
});

test('flow: offer rejected by seller, cancelled by buyer', async () => {
  for (const [u, status] of [[S, 'rejected'], [B, 'cancelled']]) {
    await env.clearFirestore();
    await market();
    const d = db(u);
    const msgs = await getDocs(query(collection(d, `chatRooms/${R}/messages`), where('offerId', '==', 'o1'), limit(1)));
    const b = writeBatch(d);
    b.update(doc(d, 'offers', 'o1'), { status, updatedAt: serverTimestamp() });
    b.update(msgs.docs[0].ref, { offerStatus: status });
    await ok(b.commit());
    await ok(send(u, R, { type: 'system', text: status }));
  }
});

for (const n of [0, 1, 5, 17, 25]) {
  test(`flow: accept with ${n} competing offers`, async () => {
    await market();
    await admin(async (d) => {
      for (let i = 0; i < n; i++) {
        const buyer = `rival${i}`, id = `c${i}`, room = roomOf(buyer);
        await setDoc(doc(d, 'chatRooms', room), roomDoc(buyer));
        await setDoc(doc(d, 'offers', id), offerDoc(id, buyer));
        await setDoc(doc(d, `chatRooms/${room}/messages`, id), msgDoc(id, buyer, { type: 'offer', offerId: id, offerStatus: 'pending' }));
      }
    });
    await ok(accept());
  });
}

test('flow: meetup, receipt, verify, complete, review, rating', async () => {
  await market({ tx: {} });
  await ok(suggest(B));
  await ok(confirm(S));
  await ok(sync(S, 'meetup_pending'));
  await ok(upload(B, `chat/${R}/receipts/r.jpg`));
  await ok(txUpd(B, { receiptUploaded: true, receiptUrl: 'u' }));
  await ok(send(B, R, { type: 'image', text: 'u' }));
  await ok(txUpd(S, { paymentVerified: true, verifiedAt: serverTimestamp() }));
  await ok(complete(B));
  await ok(send(B, R, { type: 'rating_prompt', text: 'review' }));
  for (const u of [S, B]) {
    await ok(setDoc(doc(db(B), 'notifications', `p${u}`), note(`p${u}`, u, { type: 'review_prompt', route: 'transaction', relatedId: 'o1' })));
  }
  await ok(getDoc(doc(db(B), 'reviews', `o1_${B}`)));
  await ok(review(B, S));
  await ok(review(S, B));
  await ok(getCountFromServer(query(collection(db(B), 'reviews'), where('revieweeId', '==', S))));
  await ok(updateDoc(doc(db(B), 'users', S), { rating: 5, totalReviews: 1, trustScore: 60, updatedAt: serverTimestamp() }));
});

test('flow: transaction queries and own trust counts', async () => {
  await market({ tx: {} });
  const t = collection(db(B), 'transactions'), mine = where('participants', 'array-contains', B);
  await ok(getDocs(query(t, mine)));
  await ok(getDocs(query(t, where('buyerId', '==', B), limit(50))));
  await ok(getDocs(query(collection(db(S), 'transactions'), where('sellerId', '==', S), limit(50))));
  await ok(getCountFromServer(query(t, mine, where('status', '==', 'completed'))));
  await ok(getCountFromServer(query(t, mine, where('status', '==', 'cancelled'), where('cancelledBy', '==', B))));
  await ok(getDoc(doc(db(B), 'offers', 'o1')));
  await ok(getDocs(query(collection(db(B), 'chatRooms'), where('transactionId', '==', 'o1'), where('buyerId', '==', B), limit(1))));
});

for (const [who, u] of [['buyer', B], ['seller', S]]) {
  test(`flow: cancel by ${who}`, async () => {
    await market({ tx: {} });
    await ok(cancel(u));
    await ok(send(u, R, { type: 'transaction_update', text: 'cancelled' }));
  });
}

test('flow: notification read, mark, delete', async () => {
  await market();
  const d = db(B);
  await ok(getDocs(query(collection(d, 'notifications'), where('userId', '==', B), where('isRead', '==', false), limit(20))));
  await ok(updateDoc(doc(d, 'notifications', 'n1'), { isRead: true, readAt: serverTimestamp() }));
  await ok(deleteDoc(doc(d, 'notifications', 'n1')));
  await ok(setDoc(doc(d, 'notifications', 'p'), note('p', B, { type: 'premium', route: 'premium', relatedId: B })));
});

test('flow: avatar, chat image, delete chat', async () => {
  await market();
  await ok(upload(B, `users/${B}/profile.jpg`));
  await ok(upload(B, `chats/${R}/a.jpg`));
  await ok(upload(B, `chat/${R}/receipts/r.jpg`));
  await ok(getBytes(ref(st(S), `chats/${R}/a.jpg`)));
  const d = db(B), room = doc(d, 'chatRooms', R);
  const msgs = await getDocs(query(collection(d, `chatRooms/${R}/messages`), limit(100)));
  const b = writeBatch(d);
  msgs.forEach((m) => b.delete(m.ref));
  b.delete(room);
  await ok(b.commit());
  for (const p of [`chats/${R}`, `chat/${R}`]) {
    const top = await listAll(ref(st(B), p));
    for (const f of top.items) await ok(deleteObject(f));
    for (const sub of top.prefixes) {
      for (const f of (await listAll(sub)).items) await ok(deleteObject(f));
    }
  }
});

// ================= attacks: each must be denied =================
const attack = (name, setup, op) => test(`attack: ${name}`, async () => {
  await market(setup);
  await no(op());
});
const get = (u, path) => () => getDoc(doc(db(u), path));
const list = (u, path) => () => getDocs(collection(db(u), path));
const upd = (u, path, data) => () => updateDoc(doc(db(u), path), data);
const set = (u, path, data) => () => setDoc(doc(db(u), path), data);
const del = (u, path) => () => deleteDoc(doc(db(u), path));
const meetup = { tx: { status: 'meetup_pending' } };
const done = { tx: { status: 'completed', paymentVerified: true } };

for (const u of [X, null]) {
  const who = u ?? 'signed out';
  attack(`${who} reads a chat`, {}, get(u, `chatRooms/${R}`));
  attack(`${who} lists chats`, {}, list(u, 'chatRooms'));
  attack(`${who} lists messages`, {}, list(u, `chatRooms/${R}/messages`));
  attack(`${who} reads an offer`, {}, get(u, 'offers/o1'));
  attack(`${who} lists offers`, {}, list(u, 'offers'));
  attack(`${who} reads a transaction`, { tx: {} }, get(u, 'transactions/o1'));
  attack(`${who} lists transactions`, { tx: {} }, list(u, 'transactions'));
  attack(`${who} reads a notification`, {}, get(u, 'notifications/n1'));
  attack(`${who} edits a profile`, {}, upd(u, `users/${B}`, { name: 'pwn' }));
  attack(`${who} deletes a profile`, {}, del(u, `users/${B}`));
  attack(`${who} edits an item`, {}, upd(u, `items/${ITEM}`, { price: 1 }));
  attack(`${who} deletes an item`, {}, del(u, `items/${ITEM}`));
  attack(`${who} sends a message`, {}, set(u, `chatRooms/${R}/messages/z`, msgDoc('z', u ?? 'a')));
  attack(`${who} writes config`, {}, upd(u, 'config/app', { categories: [] }));
  attack(`${who} spams a stranger`, {}, set(u, 'notifications/z', note('z', B)));
  attack(`${who} overwrites an avatar`, {}, () => upload(u, `users/${B}/profile.jpg`));
  attack(`${who} overwrites a listing photo`, {}, () => upload(u, `items/${ITEM}/img_0.jpg`));
  attack(`${who} writes into a chat folder`, {}, () => upload(u, `chats/${R}/z.jpg`));
  attack(`${who} reads a receipt`, {}, async () => {
    await seedFile(`chat/${R}/receipts/r.jpg`);
    return getBytes(ref(st(u), `chat/${R}/receipts/r.jpg`));
  });
}
attack('signed out reads items', {}, list(null, 'items'));
attack('signed out reads users', {}, list(null, 'users'));
attack('non-image upload', {}, () => upload(B, `users/${B}/profile.jpg`, { type: 'text/html' }));
attack('oversized avatar', {}, () => upload(B, `users/${B}/profile.jpg`, { bytes: 6 * 1024 * 1024 }));
attack('oversized chat image', {}, () => upload(B, `chats/${R}/big.jpg`, { bytes: 6 * 1024 * 1024 }));
attack('owner changes own studentId', {}, upd(B, `users/${B}`, { studentId: 'other' }));
attack('forged senderId', {}, set(B, `chatRooms/${R}/messages/z`, msgDoc('z', S)));
attack('participant rewrites a message', {}, upd(S, `chatRooms/${R}/messages/m1`, { text: 'changed' }));
attack('buyer marks own offer card accepted', {}, upd(B, `chatRooms/${R}/messages/m1`, { offerStatus: 'accepted' }));
attack('participant swaps room buyer', {}, upd(S, `chatRooms/${R}`, { buyerId: X }));
attack('room in two other names', {}, set(X, `chatRooms/${roomOf('v')}`, roomDoc('v')));
attack('offer with forged buyerId', {}, set(X, 'offers/z', offerDoc('z', B)));
attack('offer with forged sellerId', {}, set(B, 'offers/z', offerDoc('z', B, { sellerId: X })));
attack('buyer accepts own offer', {}, upd(B, 'offers/o1', { status: 'accepted' }));
attack('buyer edits offer price', {}, upd(B, 'offers/o1', { price: 1 }));
attack('transaction without accepted offer', {}, set(S, 'transactions/o1', txDoc('o1')));
attack('transaction with no offer at all', { offer: false }, set(S, 'transactions/zz', txDoc('zz')));
attack('buyer creates the transaction', {}, () => accept(B));
attack('confirm for the other side', { tx: {} }, () => txUpd(B, { sellerMeetupConfirmed: true }));
attack('buyer verifies own payment', { tx: { status: 'meetup_pending', receiptUploaded: true } }, () => txUpd(B, { paymentVerified: true }));
attack('seller completes the deal', meetup, () => complete(S));
attack('complete before payment verified', meetup, () => complete(B));
attack('reopen a finished deal', done, () => txUpd(S, { status: 'accepted' }));
attack('cancel a finished deal', done, () => cancel(S));
attack('cancel in the other name', { tx: {} }, () => sync(B, 'cancelled', { cancelledBy: S }));
attack('buyer relists without cancelling', { tx: {} }, upd(B, `items/${ITEM}`, { status: 'available', transactionId: 'o1' }));
attack('outsider marks a sold item available', { tx: {} }, upd(X, `items/${ITEM}`, { status: 'available' }));
attack('delete a transaction', { tx: {} }, del(B, 'transactions/o1'));
attack('review without a completed deal', { tx: {} }, () => review(B, S));
attack('review with no deal', { offer: false }, () => review(X, S));
attack('outsider reviews a finished deal', done, () => review(X, S));
attack('review oneself', done, () => review(B, B));
attack('second review', done, async () => {
  await put(`reviews/o1_${B}`, { reviewerId: B });
  return review(B, S);
});
attack('out-of-range rating', done, () => review(B, S, { rating: 500 }));
attack('outsider sets an absurd trust score', {}, upd(X, `users/${S}`, { trustScore: 9999 }));
attack('outsider grants premium to another', {}, upd(X, `users/${S}`, { subscriptionTier: 'premium' }));
attack('participant notifies a stranger', {}, set(B, 'notifications/z', note('z', X)));
attack('edit another user notification', {}, upd(S, 'notifications/n1', { isRead: true }));

// Documented residual risk: allowed by design until a Cloud Function exists.
test('residual: stranger can change reputation within range', async () => {
  await market();
  await ok(updateDoc(doc(db(X), 'users', S), { rating: 1, totalReviews: 99, trustScore: 0 }));
});

// ================= legacy data and old app builds: predicted breakage =================
const legacy = (name, fn) => test(`legacy: ${name}`, fn);

legacy('room without participantIds still opens for buyer and seller', async () => {
  const { participantIds, ...old } = roomDoc();
  await put(`chatRooms/${R}`, old);
  await ok(getDoc(doc(db(B), 'chatRooms', R)));
});
legacy('room without buyerId/sellerId still opens for a participant', async () => {
  const { buyerId, sellerId, ...old } = roomDoc();
  await put(`chatRooms/${R}`, old);
  await ok(getDoc(doc(db(B), 'chatRooms', R)));
});
legacy('transaction without participants can still be listed by buyer', async () => {
  const { participants, ...old } = txDoc('o1');
  await put('transactions/o1', old);
  await ok(getDocs(query(collection(db(B), 'transactions'), where('buyerId', '==', B))));
});
legacy('transaction without buyerId/sellerId is closed to its participant', async () => {
  const { buyerId, sellerId, ...old } = txDoc('o1');
  await put('transactions/o1', old);
  await no(getDoc(doc(db(B), 'transactions', 'o1')));
});
legacy('old build: competing-offers query is denied', async () => {
  await market();
  await no(getDocs(query(collection(db(S), 'offers'), where('itemId', '==', ITEM), where('status', '==', 'pending'))));
});
legacy('old build: room-by-transaction query is denied', async () => {
  await market({ tx: {} });
  await no(getDocs(query(collection(db(B), 'chatRooms'), where('transactionId', '==', 'o1'), limit(1))));
});
legacy('old build: buyer item update without transactionId is denied', async () => {
  await market({ tx: {} });
  const d = db(B), b = writeBatch(d);
  b.update(doc(d, 'transactions', 'o1'), { status: 'cancelled', cancelledBy: B });
  b.update(doc(d, 'items', ITEM), { status: 'available' });
  await no(b.commit());
});
legacy('old build: counting the other party is denied', async () => {
  await market({ tx: {} });
  await no(getCountFromServer(query(collection(db(B), 'transactions'), where('participants', 'array-contains', S))));
});
