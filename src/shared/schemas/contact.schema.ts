// src/shared/schemas/contact.schema.ts
// Schéma Zod pour le formulaire de contact vers l'administrateur.

import { z } from 'zod';

export const contactCategorySchema = z.enum(['question', 'bug', 'suggestion', 'other']);
export type ContactCategory = z.infer<typeof contactCategorySchema>;

export const contactMessageSchema = z.object({
  email: z.string().trim().email('Adresse e-mail invalide.').max(160),
  senderName: z.string().trim().max(80).optional(),
  category: contactCategorySchema.default('question'),
  subject: z.string().trim().max(140).optional(),
  message: z
    .string()
    .trim()
    .min(10, 'Votre message doit contenir au moins 10 caractères.')
    .max(4000, 'Votre message ne peut pas dépasser 4 000 caractères.'),
  pageUrl: z.string().trim().max(300).optional(),
  // Champ honeypot invisible (doit toujours rester vide pour un utilisateur humain)
  website: z.string().max(200).optional()
});

export type ContactMessageInput = z.infer<typeof contactMessageSchema>;

export const contactThreadReplySchema = z.object({
  message: z
    .string()
    .trim()
    .min(2, 'Votre réponse doit contenir au moins 2 caractères.')
    .max(4000, 'Votre réponse ne peut pas dépasser 4 000 caractères.'),
  website: z.string().max(200).optional()
});

export type ContactThreadReplyInput = z.infer<typeof contactThreadReplySchema>;

export const adminContactReplySchema = z.object({
  message: z
    .string()
    .trim()
    .min(2, 'La réponse doit contenir au moins 2 caractères.')
    .max(6000, 'La réponse ne peut pas dépasser 6 000 caractères.')
});

export type AdminContactReplyInput = z.infer<typeof adminContactReplySchema>;

export const adminContactComposeSchema = z.object({
  recipientEmail: z.string().trim().email('Adresse e-mail destinataire invalide.').max(160),
  recipientName: z.string().trim().max(80).optional(),
  userId: z.string().trim().max(80).optional().nullable(),
  category: contactCategorySchema.default('other'),
  subject: z
    .string()
    .trim()
    .min(2, 'L’objet doit contenir au moins 2 caractères.')
    .max(140, 'L’objet ne peut pas dépasser 140 caractères.'),
  message: z
    .string()
    .trim()
    .min(2, 'Le message doit contenir au moins 2 caractères.')
    .max(6000, 'Le message ne peut pas dépasser 6 000 caractères.')
});

export type AdminContactComposeInput = z.infer<typeof adminContactComposeSchema>;

export const adminContactStatusSchema = z.object({
  status: z.enum(['open', 'replied', 'closed'])
});

export type AdminContactStatusInput = z.infer<typeof adminContactStatusSchema>;
