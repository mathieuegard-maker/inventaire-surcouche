// src/shared/schemas/jobs.schema.ts
import { z } from 'zod';

export const createPhotoJobSchema = z.object({
  mode: z.enum(['auto', 'shelf', 'cover']).default('auto'),
  imageDataUrl: z.string().startsWith('data:image/').max(20_000_000),
  mimeType: z.string().trim().max(64).default('image/webp'),
  notifyOnComplete: z.boolean().optional().default(false)
});

export const updatePhotoJobItemSchema = z.object({
  selected: z.boolean().optional(),
  ignored: z.boolean().optional(),
  selectedOptionIsbn13: z.string().trim().max(32).nullable().optional(),
  selectedCoverKey: z.string().trim().max(120).nullable().optional(),
  selectedCoverUrl: z.string().trim().max(2048).nullable().optional(),
  isIntegral: z.boolean().optional(),
  integralMode: z.enum(['create_separate', 'convert_self']).optional(),
  includedVolumes: z.array(z.string().trim().max(20)).max(200).optional()
});

export const retryPhotoItemBnfSchema = z.object({
  title: z.string().trim().max(200).optional(),
  series: z.string().trim().max(200).optional(),
  volumeNumber: z.string().trim().max(20).optional(),
  author: z.string().trim().max(150).optional(),
  publisher: z.string().trim().max(150).optional(),
  isbn: z.string().trim().max(25).optional()
});

export const commitPhotoJobSchema = z.object({
  targetStatus: z.enum(['owned', 'wish']).default('owned'),
  itemIds: z.array(z.string().trim().min(1).max(80)).max(200).optional(),
  async: z.boolean().optional(),
  archiveAfterCommit: z.boolean().optional().default(true)
});
