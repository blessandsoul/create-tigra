import { z } from 'zod';

// Offset lists are for browsing. A page ceiling bounds how far the database
// can be asked to walk before returning a page, even when limit is also large.
export const MAX_PAGE = 1000;

export const PaginationSchema = z.object({
  page: z.coerce.number().int().min(1).max(MAX_PAGE).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

export type PaginationInput = z.infer<typeof PaginationSchema>;

export function calculateOffset(page: number, limit: number): number {
  return (page - 1) * limit;
}
