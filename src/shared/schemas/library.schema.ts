// src/shared/schemas/library.schema.ts
import { z } from 'zod';
import { bookMainCategorySchema, ownershipStatusSchema } from './book.schema';

export const libraryBookOverridePatchSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  authors: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  scriptwriters: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  illustrators: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  colorists: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  seriesId: z.string().trim().max(80).nullable().optional(),
  seriesName: z.string().trim().max(200).nullable().optional(),
  volumeNumber: z.number().int().positive().nullable().optional(),
  volumeLabel: z.string().trim().max(40).nullable().optional(),
  sortOrder: z.number().nullable().optional(),
  isHorsSerie: z.boolean().optional(),
  isIntegral: z.boolean().optional(),
  includedVolumes: z.array(z.string().trim().max(20)).max(200).optional(),
  publisher: z.string().trim().max(150).nullable().optional(),
  publishYear: z.string().trim().max(10).nullable().optional(),
  pageCount: z.number().int().positive().max(20000).nullable().optional(),
  mainCategory: bookMainCategorySchema.optional(),
  genres: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
  coverKey: z.string().trim().max(80).nullable().optional(),
  hiddenSeriesIds: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  oneShotForced: z.boolean().optional(),
  propagateGenresToSeries: z.boolean().optional(),
  /** Réservé au compte Administrateur (vérifié côté serveur sur `auth.isAdmin`) : propage les champs factuels en Couche 2. */
  propagateToCentral: z.boolean().optional()
});

export const batchStatusSchema = z.object({
  bookIds: z.array(z.string().trim().min(1)).min(1).max(200),
  status: ownershipStatusSchema,
  /** Pour les livres prêtés inclus dans une suppression : bookId -> 'keep' | 'return_and_delete'. */
  lentDecisions: z.record(z.string(), z.enum(['keep', 'return_and_delete'])).optional()
});

export const batchGenresModeSchema = z.enum(['add', 'replace', 'remove']);
export type BatchGenresMode = z.infer<typeof batchGenresModeSchema>;

export const batchGenresSchema = z
  .object({
    bookIds: z.array(z.string().trim().min(1)).max(200).optional(),
    seriesIds: z.array(z.string().trim().min(1)).max(100).optional(),
    mainCategory: bookMainCategorySchema.optional(),
    genres: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
    genresMode: batchGenresModeSchema.default('add')
  })
  .refine(
    (data) => (data.bookIds?.length ?? 0) > 0 || (data.seriesIds?.length ?? 0) > 0,
    {
      message: 'Sélectionnez au moins un ouvrage ou une série.'
    }
  )
  .refine(
    (data) =>
      data.mainCategory !== undefined ||
      (Array.isArray(data.genres) && data.genres.length > 0) ||
      data.genresMode === 'replace',
    {
      message: 'Sélectionnez un genre principal ou au moins un genre secondaire.'
    }
  );

export const createLoanSchema = z.object({
  bookIds: z.array(z.string().trim().min(1)).min(1).max(100),
  borrowerName: z.string().trim().min(1).max(120),
  notes: z.string().trim().max(1000).optional()
});

export const returnLoanSchema = z.object({
  bookIds: z.array(z.string().trim().min(1)).min(1).max(100)
});

export const manualBookMatchMergeSchema = z.object({
  targetIsbn13: z.string().trim().min(10).max(20).optional(),
  overrides: libraryBookOverridePatchSchema.optional()
});

export const mergeBooksSchema = z.object({
  keepBookId: z.string().trim().min(1).max(80),
  dropBookId: z.string().trim().min(1).max(80),
  overrides: libraryBookOverridePatchSchema.optional()
});
