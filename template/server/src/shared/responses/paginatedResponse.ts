import { MAX_PAGE } from '@shared/schemas/pagination.schema.js';

export function paginatedResponse<T>(
  message: string,
  items: T[],
  page: number,
  limit: number,
  totalItems: number,
): {
  success: true;
  message: string;
  data: {
    items: T[];
    pagination: {
      page: number;
      limit: number;
      totalItems: number;
      totalPages: number;
      hasNextPage: boolean;
      hasPreviousPage: boolean;
    };
  };
} {
  // Report only the pages the API accepts. totalItems still counts every match.
  const totalPages = Math.min(MAX_PAGE, Math.ceil(totalItems / limit));
  return {
    success: true as const,
    message,
    data: {
      items,
      pagination: {
        page,
        limit,
        totalItems,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
      },
    },
  };
}
