export type CosignReviewV1 =
  | { readonly mode: 'standalone' }
  | { readonly mode: 'combined'; readonly review_started: boolean; readonly writer_model: string };
