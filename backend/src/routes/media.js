import express from 'express';
import mongoose from 'mongoose';
import Media from '../models/Media.js';
import Chat from '../models/Chat.js';
import Connection from '../models/Connection.js';
import { env } from '../config/env.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { getRetentionCutoff } from '../jobs/purge.js';

const router = express.Router();
const MEDIA_CACHE_CONTROL = 'private, max-age=172800, immutable';

async function findAcceptedChat(chatId, userId) {
  if (!mongoose.isValidObjectId(chatId)) return null;
  const chat = await Chat.findById(chatId).select('participants').lean();
  if (!chat || !chat.participants.some((participant) => participant.toString() === userId)) {
    return null;
  }

  const hasConnection = await Connection.exists({
    $or: [
      { requester: userId, recipient: mongoose.trusted({ $in: chat.participants }) },
      { recipient: userId, requester: mongoose.trusted({ $in: chat.participants }) },
    ],
    status: 'accepted',
  });
  return hasConnection ? chat : null;
}

router.post('/:chatId/upload', requireAuth, asyncHandler(async (req, res) => {
  const chat = await findAcceptedChat(req.params.chatId, req.user.sub);
  if (!chat) {
    return res.status(404).json({ error: { code: 'CHAT_NOT_FOUND', message: 'Chat not found.' } });
  }

  const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (buffer.length < 29) {
    return res.status(400).json({ error: { code: 'INVALID_IMAGE', message: 'Encrypted image data is required.' } });
  }
  if (buffer.length > env.MAX_IMAGE_BYTES) {
    return res.status(413).json({ error: { code: 'IMAGE_TOO_LARGE', message: 'Images must be 5 MB or smaller.' } });
  }

  const declaredContentType = req.get('X-Image-Content-Type');
  if (declaredContentType !== 'application/octet-stream') {
    return res.status(400).json({ error: { code: 'INVALID_IMAGE', message: 'Encrypted image data is required.' } });
  }

  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + env.RETENTION_HOURS * 3600000);
  const media = await Media.create({
    chat: chat._id,
    uploader: req.user.sub,
    data: buffer,
    size: buffer.length,
    contentType: 'application/octet-stream',
    createdAt,
    expiresAt,
    purgeAt: expiresAt,
  });

  res.status(201).json({
    ok: true,
    mediaId: media._id.toString(),
    imageUrl: `/api/media/${media._id.toString()}`,
  });
}));

router.get('/:mediaId', requireAuth, asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.mediaId)) {
    return res.status(404).json({ error: { code: 'MEDIA_NOT_FOUND', message: 'Media not found.' } });
  }

  const media = await Media.findById(req.params.mediaId)
    .select('chat contentType createdAt expiresAt')
    .lean();
  if (!media) return res.status(404).json({ error: { code: 'MEDIA_NOT_FOUND', message: 'Media not found.' } });

  const now = new Date();
  const cutoff = getRetentionCutoff(now);
  if (media.expiresAt <= now || media.createdAt < cutoff) {
    return res.status(404).json({ error: { code: 'MEDIA_NOT_FOUND', message: 'Media not found.' } });
  }

  const acceptedChat = await findAcceptedChat(media.chat, req.user.sub);
  if (!acceptedChat) return res.status(404).json({ error: { code: 'MEDIA_NOT_FOUND', message: 'Media not found.' } });

  const etag = `"${media._id.toString()}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', MEDIA_CACHE_CONTROL);
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.get('If-None-Match') === etag) {
    return res.status(304).end();
  }

  const blob = await Media.findById(media._id).select('+data').lean();
  if (!blob?.data) {
    return res.status(404).json({ error: { code: 'MEDIA_NOT_FOUND', message: 'Media not found.' } });
  }

  const payload = Buffer.isBuffer(blob.data)
    ? blob.data
    : Buffer.from(blob.data.buffer, blob.data.byteOffset, blob.data.byteLength);
  res.setHeader('Content-Type', blob.contentType || media.contentType || 'application/octet-stream');
  res.send(payload);
}));

export default router;
