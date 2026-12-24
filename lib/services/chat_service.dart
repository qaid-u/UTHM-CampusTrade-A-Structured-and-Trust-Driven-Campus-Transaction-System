import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/foundation.dart';
import '../models/chat_room_model.dart';
import '../models/message_model.dart';
import 'notification_service.dart';

class ChatService {
  static final FirebaseFirestore _db = FirebaseFirestore.instance;

  static String generateRoomId({
    required String itemId,
    required String buyerId,
    required String sellerId,
  }) {
    final ids = [itemId, buyerId, sellerId];
    ids.sort();
    return ids.join('_');
  }

  static Future<String> getOrCreateRoom({
    required String itemId,
    required String itemTitle,
    required String itemThumbnail,
    required String buyerId,
    required String sellerId,
  }) async {
    final roomId = generateRoomId(
      itemId: itemId,
      buyerId: buyerId,
      sellerId: sellerId,
    );

    final ref = _db.collection('chatRooms').doc(roomId);

    DocumentSnapshot<Map<String, dynamic>> doc;
    try {
      debugPrint(
        '🔍 Fetching chat room: $roomId (buyerId: $buyerId, sellerId: $sellerId)',
      );
      doc = await ref.get().timeout(
        const Duration(seconds: 3),
        onTimeout: () => throw Exception('Timeout fetching chat room info'),
      );
    } catch (e) {
      debugPrint('❌ Error reading chat room document $roomId: $e');
      rethrow;
    }

    if (!doc.exists) {
      debugPrint('🆕 Creating new chat room: $roomId');
      final room = ChatRoomModel(
        roomId: roomId,
        itemId: itemId,
        itemTitle: itemTitle,
        itemThumbnail: itemThumbnail,
        buyerId: buyerId,
        sellerId: sellerId,
        participantIds: [buyerId, sellerId],
        lastMessage: 'Chat started',
        lastMessageType: 'system',
        updatedAt: DateTime.now(),
        unreadCounts: {buyerId: 0, sellerId: 0},
      );
      try {
        // CRITICAL: Use set() WITHOUT merge for new documents to trigger 'allow create' rule
        await ref.set(room.toFirestore());
        debugPrint('✅ Chat room created successfully');
      } catch (e) {
        debugPrint('❌ Error creating chat room document $roomId: $e');
        rethrow;
      }
    } else {
      debugPrint('🔄 Chat room exists, updating metadata');
      try {
        // Update item title and thumbnail in case they changed
        await ref.update({
          'itemTitle': itemTitle,
          'itemThumbnail': itemThumbnail,
        });
      } catch (e) {
        debugPrint('❌ Error updating chat room document $roomId: $e');
        rethrow;
      }
    }

    return roomId;
  }

  static Future<void> sendMessage({
    required String roomId,
    required String senderId,
    required String text,
    String type = 'text',
    String? offerId,
    double? offerPrice,
    String? offerStatus,
    String? itemId,
  }) async {
    debugPrint('💬 ChatService.sendMessage called');
    debugPrint('  - roomId: $roomId');
    debugPrint('  - senderId: $senderId');
    debugPrint('  - type: $type');

    final msgRef = _db
        .collection('chatRooms')
        .doc(roomId)
        .collection('messages')
        .doc();

    final msg = MessageModel(
      id: msgRef.id,
      senderId: senderId,
      type: type,
      text: text,
      createdAt: DateTime.now(),
      offerId: offerId,
      offerPrice: offerPrice,
      offerStatus: offerStatus,
      itemId: itemId,
    );

    debugPrint('  - message data: ${msg.toFirestore()}');

    final batch = _db.batch();

    batch.set(msgRef, msg.toFirestore());

    final roomRef = _db.collection('chatRooms').doc(roomId);
    final roomDoc = await roomRef.get();
    // A deleted chat cannot be recreated by a status message; skip it so the
    // transaction step that triggered it still succeeds.
    if (!roomDoc.exists && type != 'text') return;
    final participants = List<String>.from(
      roomDoc.data()?['participantIds'] ?? const <String>[],
    );

    final updateData = {
      'lastMessage': text,
      'lastMessageType': type,
      'lastSenderId': senderId,
      'updatedAt': FieldValue.serverTimestamp(),
    };

    for (final participantId in participants) {
      if (participantId != senderId) {
        updateData['unreadCounts.$participantId'] = FieldValue.increment(1);
      }
    }

    if (offerId != null) {
      updateData['latestOfferId'] = offerId;
    }

    debugPrint('  - updating room with: $updateData');

    batch.set(roomRef, updateData, SetOptions(merge: true));

    await batch.commit();
    debugPrint('ChatService.sendMessage completed');

    if (type == 'text') {
      unawaited(
        _notifyMessageReceivers(
          roomId: roomId,
          senderId: senderId,
          text: text,
          participants: participants,
        ),
      );
    }
  }

  static Future<void> _notifyMessageReceivers({
    required String roomId,
    required String senderId,
    required String text,
    required List<String> participants,
  }) async {
    try {
      final senderDoc = await _db.collection('users').doc(senderId).get();
      final senderName =
          senderDoc.data()?['name']?.toString().trim().isNotEmpty == true
          ? senderDoc.data()!['name'].toString()
          : 'Someone';
      final preview = text.length > 70 ? '${text.substring(0, 67)}...' : text;

      await NotificationService.instance.notifyMultipleUsers(
        userIds: participants,
        excludeUserId: senderId,
        title: 'New Message',
        body: '$senderName: $preview',
        type: 'message',
        relatedId: roomId,
        relatedType: 'chatRoom',
        route: 'chat',
        chatRoomId: roomId,
      );
    } catch (e) {
      debugPrint('Chat notification failed (non-fatal): $e');
    }
  }

  static Future<void> deleteChatRoomForUser({
    required String roomId,
    required String userId,
  }) async {
    final roomRef = _db.collection('chatRooms').doc(roomId);
    final roomDoc = await roomRef.get();
    if (!roomDoc.exists) return;

    final participants = List<String>.from(
      roomDoc.data()?['participantIds'] ?? const <String>[],
    );
    if (!participants.contains(userId)) {
      throw Exception('You are not a participant in this chat.');
    }

    final messages = await roomRef.collection('messages').limit(100).get();
    var batch = _db.batch();
    var operations = 0;

    for (final message in messages.docs) {
      batch.delete(message.reference);
      operations++;
      if (operations >= 450) {
        await batch.commit();
        batch = _db.batch();
        operations = 0;
      }
    }

    batch.delete(roomRef);
    await batch.commit();
  }
}
