// Main client
export { SaferLayerClient, SaferLayerClient as default } from './client.js';

// Types
export type {
  // Options
  SaferLayerClientOptions,
  RequestOptions,
  WatermarkInput,
  PdfWatermarkInput,
  WatermarkOptions,
  
  // Results
  WatermarkResult,
  PdfWatermarkResult,
  ResultFor,
  WatermarkStatus,
  WatermarkPageProgress,
  WatermarkMetadata,
  PdfWatermarkMetadata,
  HealthCheckResponse,
  
  // Enums/Unions
  FilterName,
  WatermarkFileType,
  WatermarkJobStatus,
  ImageSize,
} from './types/index.js';

export { VALID_FILTER_NAMES } from './types/index.js';

// Errors
export {
  SaferLayerError,
  AuthenticationError,
  ValidationError,
  NotFoundError,
  ServiceUnavailableError,
  NotReadyError,
  TimeoutError,
  MaxRetriesExceededError,
  QuotaExceededError,
  PayloadTooLargeError,
  PartialFailureError,
} from './errors/index.js';

export type { BatchFailure, BatchSuccess } from './errors/index.js';

// Resources (for advanced usage)
export { Watermarks } from './resources/watermarks.js';
export { Health } from './resources/health.js';
