import express from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import Chat from '../models/Chat.js';
import Connection from '../models/Connection.js';
import User from '../models/User.js';
import Message from '../models/Message.js';
import Media from '../models/Media.js';
import { env } from '../config/env.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { validateBody } from '../middleware/validate.js';
import { toMessageDto } from '../utils/dto.js';
import { getRetentionCutoff, maybePurgeExpiredRecords } from '../jobs/purge.js';

const DEFAULT_HISTORY_LIMIT = 40;
const MAX_HISTORY_LIMIT = 100;
const MESSAGE_PROJECTION = '_id chat sender type payload imageUrl caption media clientId createdAt expiresAt readAt';
const OBJECT_ID_PATTERN = /^[a-fA-F0-9]{24}$/;

const router = express.Router();

const messageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text'),
    payload: z.string().regex(/^enc1:[A-Za-z0-9+/]+={0,2}$/).max(3000),
    clientId: z.string().min(1).max(200),
  }).strict(),
  z.object({
    type: z.literal('image'),
    imageUrl: z.string().regex(/^\/api\/media\/[a-fA-F0-9]{24}$/),
    caption: z.string().regex(/^enc1:[A-Za-z0-9+/]+={0,2}$/).max(4000).optional(),
    clientId: z.string().min(1).max(200),
  }).strict(),
]);

const deleteMessagesSchema = z.object({
  messageIds: z.array(z.string().regex(/^[a-f\d]{24}$/i))
    .min(1)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length, 'Message IDs must be unique.'),
}).strict();

function isParticipant(chat, userId) {
  return chat.participants.some((participant) => participant.toString() === userId);
}

function emitMessage(io, chat, message) {
  emitToParticipants(io, chat, 'chat:message', {
    chatId: chat._id.toString(),
    message,
  });
}

function emitToParticipants(io, chat, event, payload) {
  for (const participant of chat.participants) {
    io?.to(`user:${participant.toString()}`).emit(event, payload);
  }
}

router.get('/', requireAuth, asyncHandler(async (req, res) => {
  maybePurgeExpiredRecords();

  const now = new Date();
  const cutoff = getRetentionCutoff(now);
  const userId = new mongoose.Types.ObjectId(req.user.sub);
  const chats = await Chat.find({ participants: req.user.sub })
    .select('_id participants')
    .populate('participants', 'userId displayName publicKey')
    .lean();

  if (chats.length === 0) {
    return res.json([]);
  }

  const chatIds = chats.map((chat) => chat._id);
  const visibleMatch = {
    chat: { $in: chatIds },
    createdAt: { $gte: cutoff },
    expiresAt: { $gt: now },
  };

  const [lastMessages, unreadCounts] = await Promise.all([
    Message.aggregate([
      { $match: visibleMatch },
      { $sort: { createdAt: -1, _id: -1 } },
      { $group: { _id: '$chat', message: { $first: '$$ROOT' } } },
      {
        $project: {
          message: {
            _id: '$message._id',
            chat: '$message.chat',
            sender: '$message.sender',
            type: '$message.type',
            payload: '$message.payload',
            imageUrl: '$message.imageUrl',
            caption: '$message.caption',
            media: '$message.media',
            clientId: '$message.clientId',
            createdAt: '$message.createdAt',
            expiresAt: '$message.expiresAt',
            readAt: '$message.readAt',
          },
        },
      },
    ]),
    Message.aggregate([
      {
        $match: {
          chat: { $in: chatIds },
          sender: { $ne: userId },
          readAt: null,
          createdAt: { $gte: cutoff },
          expiresAt: { $gt: now },
        },
      },
      { $group: { _id: '$chat', count: { $sum: 1 } } },
    ]),
  ]);

  const lastMessageByChat = new Map(
    lastMessages.map((entry) => [entry._id.toString(), entry.message]),
  );
  const unreadByChat = new Map(
    unreadCounts.map((entry) => [entry._id.toString(), entry.count]),
  );

  const results = chats.map((chat) => {
    const chatId = chat._id.toString();
    const peer = chat.participants.find((p) => p._id.toString() !== req.user.sub);
    const lastMessage = lastMessageByChat.get(chatId);
    return {
      chatId,
      peer: {
        userId: peer.userId,
        displayName: peer.displayName,
        publicKey: peer.publicKey,
      },
      lastMessage: lastMessage ? toMessageDto(lastMessage) : null,
      unreadCount: unreadByChat.get(chatId) ?? 0,
    };
  });

  res.json(results);
}));

router.get('/:chatId/messages', requireAuth, asyncHandler(async (req, res) => {
  maybePurgeExpiredRecords();

  const chat = await Chat.findById(req.params.chatId).select('participants').lean();
  if (!chat || !isParticipant(chat, req.user.sub)) return res.status(404).json({ error: { code: 'CHAT_NOT_FOUND', message: 'Chat not found.' } });

  const hasConnection = await Connection.exists({
    $or: [
      { requester: req.user.sub, recipient: mongoose.trusted({ $in: chat.participants }) },
      { recipient: req.user.sub, requester: mongoose.trusted({ $in: chat.participants }) },
    ],
    status: 'accepted',
  });
  if (!hasConnection) return res.status(404).json({ error: { code: 'CHAT_NOT_FOUND', message: 'Chat not found.' } });

  const now = new Date();
  const cutoff = getRetentionCutoff(now);
  const before = req.query.before ? req.query.before.toString().trim() : null;
  const requestedLimit = Number(req.query.limit || DEFAULT_HISTORY_LIMIT);
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(requestedLimit, MAX_HISTORY_LIMIT))
    : DEFAULT_HISTORY_LIMIT;

  const query = {
    chat: chat._id,
    createdAt: mongoose.trusted({ $gte: cutoff }),
    expiresAt: mongoose.trusted({ $gt: now }),
  };

  let sort = { _id: -1 };
  if (before) {
    if (OBJECT_ID_PATTERN.test(before)) {
      query._id = mongoose.trusted({ $lt: new mongoose.Types.ObjectId(before) });
    } else {
      const asNumber = Number(before);
      const beforeDate = Number.isFinite(asNumber) ? new Date(asNumber) : new Date(before);
      if (!Number.isNaN(beforeDate.getTime())) {
        query.createdAt = mongoose.trusted({ $gte: cutoff, $lt: beforeDate });
        sort = { createdAt: -1, _id: -1 };
      }
    }
  }

  const messages = await Message.find(query)
    .select(MESSAGE_PROJECTION)
    .sort(sort)
    .limit(limit)
    .lean();
  res.json(messages.map(toMessageDto).reverse());
}));

router.post('/:chatId/messages', requireAuth, validateBody(messageSchema), asyncHandler(async (req, res) => {
  const chat = await Chat.findById(req.params.chatId).select('participants').lean();
  if (!chat || !isParticipant(chat, req.user.sub)) return res.status(404).json({ error: { code: 'CHAT_NOT_FOUND', message: 'Chat not found.' } });

  const hasConnection = await Connection.exists({
    $or: [
      { requester: req.user.sub, recipient: mongoose.trusted({ $in: chat.participants }) },
      { recipient: req.user.sub, requester: mongoose.trusted({ $in: chat.participants }) },
    ],
    status: 'accepted',
  });
  if (!hasConnection) return res.status(404).json({ error: { code: 'CHAT_NOT_FOUND', message: 'Chat not found.' } });

  const mediaId = req.body.type === 'image'
    ? req.body.imageUrl.slice('/api/media/'.length)
    : null;
  const [mediaExists, existingMessage] = await Promise.all([
    mediaId
      ? Media.exists({ _id: mediaId, chat: chat._id, uploader: req.user.sub })
      : null,
    Message.findOne({
      chat: chat._id,
      sender: req.user.sub,
      clientId: req.body.clientId,
    }).select(MESSAGE_PROJECTION).lean(),
  ]);
  if (mediaId && !mediaExists) {
    return res.status(400).json({ error: { code: 'INVALID_IMAGE', message: 'Upload a valid image for this chat before sending it.' } });
  }

  const caption = req.body.type === 'image'
    ? req.body.caption?.trim() || null
    : null;
  if (existingMessage) {
    const sameContent = existingMessage.type === req.body.type
      && (req.body.type === 'text'
        ? existingMessage.payload === req.body.payload
        : existingMessage.imageUrl === req.body.imageUrl
          && existingMessage.caption === caption);
    if (!sameContent) {
      return res.status(409).json({
        error: {
          code: 'CLIENT_ID_CONFLICT',
          message: 'This client message ID was already used for different content.',
        },
      });
    }

    const existingDto = toMessageDto(existingMessage);
    emitMessage(req.app.get('io'), chat, existingDto);
    return res.status(200).json({ ok: true, message: existingDto });
  }

  const createdAt = new Date();
  const retentionMs = env.RETENTION_HOURS * 3600000;
  const expiresAt = new Date(createdAt.getTime() + retentionMs);
  const message = await Message.create({
    chat: chat._id,
    sender: req.user.sub,
    type: req.body.type,
    payload: req.body.type === 'text' ? req.body.payload : null,
    imageUrl: req.body.type === 'image' ? req.body.imageUrl : null,
    caption,
    media: mediaExists?._id ?? null,
    clientId: req.body.clientId,
    createdAt,
    expiresAt,
    purgeAt: expiresAt,
  });

  const messageDto = toMessageDto(message);
  emitMessage(req.app.get('io'), chat, messageDto);

  res.status(201).json({ ok: true, message: messageDto });
}));

router.post('/:chatId/read', requireAuth, asyncHandler(async (req, res) => {
  const chat = await Chat.findById(req.params.chatId).select('participants').lean();
  if (!chat || !isParticipant(chat, req.user.sub)) return res.status(404).json({ error: { code: 'CHAT_NOT_FOUND', message: 'Chat not found.' } });

  const now = new Date();
  const cutoff = getRetentionCutoff(now);
  const unreadMessages = await Message.find({
    chat: chat._id,
    sender: mongoose.trusted({ $ne: req.user.sub }),
    readAt: null,
    createdAt: mongoose.trusted({ $gte: cutoff }),
    expiresAt: mongoose.trusted({ $gt: now }),
  }).select('_id').lean();
  if (unreadMessages.length > 0) {
    const readAt = new Date();
    const messageIds = unreadMessages.map((message) => message._id.toString());
    await Message.updateMany(
      { _id: mongoose.trusted({ $in: unreadMessages.map((message) => message._id) }), readAt: null },
      { $set: { readAt } },
    );
    const otherParticipant = chat.participants.find(
      (participant) => participant.toString() !== req.user.sub,
    );
    req.app.get('io')
      ?.to(`user:${otherParticipant.toString()}`)
      .emit('chat:read', {
        chatId: chat._id.toString(),
        messageIds,
        readAt,
      });
  }
  res.json({ ok: true });
}));

router.post('/:chatId/messages/delete', requireAuth, validateBody(deleteMessagesSchema), asyncHandler(async (req, res) => {
  const chat = await Chat.findById(req.params.chatId).select('participants').lean();
  if (!chat || !isParticipant(chat, req.user.sub)) return res.status(404).json({ error: { code: 'CHAT_NOT_FOUND', message: 'Chat not found.' } });

  const messages = await Message.find({
    chat: chat._id,
    sender: req.user.sub,
    _id: mongoose.trusted({ $in: req.body.messageIds }),
  }).select('_id media imageUrl').lean();
  if (messages.length !== req.body.messageIds.length) {
    return res.status(404).json({ error: { code: 'MESSAGE_NOT_FOUND', message: 'One or more selected messages could not be found.' } });
  }

  const messageObjectIds = messages.map((message) => message._id);
  const mediaIds = messages
    .map((message) => message.media
      ?? message.imageUrl?.match(/^\/api\/media\/([a-fA-F0-9]{24})$/)?.[1])
    .filter(Boolean);
  await Message.deleteMany({ _id: mongoose.trusted({ $in: messageObjectIds }) });
  if (mediaIds.length > 0) {
    await Media.deleteMany({
      _id: mongoose.trusted({ $in: mediaIds }),
      chat: chat._id,
    });
  }
  for (const message of messages) {
    emitToParticipants(req.app.get('io'), chat, 'chat:message_deleted', {
      chatId: chat._id.toString(),
      messageId: message._id.toString(),
    });
  }
  res.json({ ok: true, deletedCount: messages.length });
}));

router.delete('/:chatId/messages', requireAuth, asyncHandler(async (req, res) => {
  const chat = await Chat.findById(req.params.chatId).select('participants').lean();
  if (!chat || !isParticipant(chat, req.user.sub)) return res.status(404).json({ error: { code: 'CHAT_NOT_FOUND', message: 'Chat not found.' } });

  await Message.deleteMany({ chat: chat._id });
  await Media.deleteMany({ chat: chat._id });
  emitToParticipants(req.app.get('io'), chat, 'chat:cleared', {
    chatId: chat._id.toString(),
  });
  res.json({ ok: true });
}));

router.delete('/:chatId/messages/:messageId', requireAuth, asyncHandler(async (req, res) => {
  const chat = await Chat.findById(req.params.chatId).select('participants').lean();
  if (!chat || !isParticipant(chat, req.user.sub)) return res.status(404).json({ error: { code: 'CHAT_NOT_FOUND', message: 'Chat not found.' } });

  const message = await Message.findOne({ _id: req.params.messageId, chat: chat._id, sender: req.user.sub }).select('_id media imageUrl').lean();
  if (!message) return res.status(404).json({ error: { code: 'MESSAGE_NOT_FOUND', message: 'Message not found.' } });
  await Message.deleteOne({ _id: message._id });
  const mediaId = message.media
    ?? message.imageUrl?.match(/^\/api\/media\/([a-fA-F0-9]{24})$/)?.[1];
  if (mediaId) await Media.deleteOne({ _id: mediaId, chat: chat._id });
  emitToParticipants(req.app.get('io'), chat, 'chat:message_deleted', {
    chatId: chat._id.toString(),
    messageId: message._id.toString(),
  });
  res.json({ ok: true });
}));

export default router;
