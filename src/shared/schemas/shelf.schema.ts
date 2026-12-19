// src/shared/schemas/shelf.schema.ts
import { z } from 'zod';

const shelfLevelLabelSchema = z.string().trim().min(1, 'Nom de niveau requis.').max(40, '40 caractères maximum.');

export const shelfConfigSchema = z.object({
  levelLabels: z
    .array(shelfLevelLabelSchema)
    .min(1, 'Configurez au moins 1 niveau.')
    .max(3, 'Maximum 3 niveaux.'),
  /** Lors d'une réduction de niveaux (ex. 3 -> 2), 'promote' remonte les livres au niveau parent et supprime les nœuds trop profonds. */
  overflowMode: z.enum(['reject', 'promote', 'clear']).default('reject')
});

export const createShelfSchema = z.object({
  name: z.string().trim().min(1, 'Nom requis.').max(80, '80 caractères maximum.'),
  parentId: z.string().trim().min(1).max(80).nullable().optional()
});

export const updateShelfSchema = z
  .object({
    name: z.string().trim().min(1, 'Nom requis.').max(80, '80 caractères maximum.').optional(),
    parentId: z.string().trim().min(1).max(80).nullable().optional(),
    sortOrder: z.number().int().min(0).max(10000).optional()
  })
  .refine((d) => d.name !== undefined || d.parentId !== undefined || d.sortOrder !== undefined, {
    message: 'Aucune modification fournie.'
  });

export const deleteShelfSchema = z.object({
  mode: z.enum(['clear', 'move']).default('clear'),
  targetShelfId: z.string().trim().min(1).max(80).nullable().optional()
});

export const reorderShelvesSchema = z.object({
  parentId: z.string().trim().min(1).max(80).nullable().optional(),
  orderedIds: z.array(z.string().trim().min(1).max(80)).min(1).max(500)
});

export const batchShelfSchema = z
  .object({
    bookIds: z.array(z.string().trim().min(1).max(80)).max(500).optional(),
    seriesIds: z.array(z.string().trim().min(1).max(80)).max(100).optional(),
    shelfId: z.string().trim().min(1).max(80).nullable()
  })
  .refine((d) => (d.bookIds?.length ?? 0) > 0 || (d.seriesIds?.length ?? 0) > 0, {
    message: 'Sélectionnez au moins un ouvrage ou une série.'
  });
