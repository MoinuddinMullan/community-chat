import mongoose from 'mongoose';
import cron from 'node-cron';
import Message from '../models/Message.js';
import Media from '../models/Media.js';
import Session from '../models/Session.js';
import { env } from '../config/env.js';

const BATCH_SIZE = 200;
const LAZY_PURGE_INTERVAL_MS = 30 * 60 * 1000;
const MEDIA_URL_PATTERN = /^\/api\/media\/([a-fA-F0-9]{24})$/;

let lastPurgeAt = 0;
let activePurge = null;

export function getRetentionCutoff(now = new Date()) {
  return new Date(now.getTime() - env.RETENTION_HOURS * 3600000);
}

export async function purgeExpiredRecords(now = new Date()) {
  const cutoff = getRetentionCutoff(now);
  let deletedMessages = 0;
  let deletedMedia = 0;
  let deletedSessions = 0;

  try {
    const expiredMessageFilter = {
      $or: [
        { createdAt: mongoose.trusted({ $lt: cutoff }) },
        { purgeAt: mongoose.trusted({ $lte: now }) },
      ],
    };

    while (true) {
      const batch = await Message.find(expiredMessageFilter)
        .select('_id media imageUrl')
        .limit(BATCH_SIZE)
        .lean();
      if (batch.length === 0) break;

      const mediaIds = [];
      const messageIds = [];
      for (const message of batch) {
        messageIds.push(message._id);
        const mediaId = message.media ?? message.imageUrl?.match(MEDIA_URL_PATTERN)?.[1];
        if (mediaId) mediaIds.push(mediaId);
      }

      if (mediaIds.length > 0) {
        const mediaResult = await Media.deleteMany({
          _id: mongoose.trusted({ $in: mediaIds }),
        });
        deletedMedia += mediaResult.deletedCount ?? 0;
      }

      const messageResult = await Message.deleteMany({
        _id: mongoose.trusted({ $in: messageIds }),
      });
      deletedMessages += messageResult.deletedCount ?? 0;

      if (batch.length < BATCH_SIZE) break;
    }

    const expiredMediaFilter = {
      $or: [
        { createdAt: mongoose.trusted({ $lt: cutoff }) },
        { purgeAt: mongoose.trusted({ $lte: now }) },
      ],
    };

    while (true) {
      const batch = await Media.find(expiredMediaFilter)
        .select('_id')
        .limit(BATCH_SIZE)
        .lean();
      if (batch.length === 0) break;

      const mediaResult = await Media.deleteMany({
        _id: mongoose.trusted({ $in: batch.map((media) => media._id) }),
      });
      deletedMedia += mediaResult.deletedCount ?? 0;

      if (batch.length < BATCH_SIZE) break;
    }

    const sessionResult = await Session.deleteMany({
      expiresAt: mongoose.trusted({ $lte: now }),
    });
    deletedSessions = sessionResult.deletedCount ?? 0;

    lastPurgeAt = Date.now();
    if (deletedMessages > 0 || deletedMedia > 0 || deletedSessions > 0) {
      console.log(
        `[purge] Removed ${deletedMessages} messages, ${deletedMedia} images/media, and ${deletedSessions} sessions.`,
      );
    }
    return { deletedMessages, deletedMedia, deletedSessions };
  } catch (error) {
    console.error('[purge] Failed to purge expired records.', error);
    return { deletedMessages, deletedMedia, deletedSessions, error };
  }
}

export function maybePurgeExpiredRecords() {
  if (activePurge || Date.now() - lastPurgeAt < LAZY_PURGE_INTERVAL_MS) {
    return;
  }
  activePurge = purgeExpiredRecords().finally(() => {
    activePurge = null;
  });
}

export function schedulePurgeJobs() {
  const purgeNow = () => {
    if (activePurge) return activePurge;
    activePurge = purgeExpiredRecords().finally(() => {
      activePurge = null;
    });
    return activePurge;
  };

  void purgeNow();
  cron.schedule('0 * * * *', purgeNow);
}
