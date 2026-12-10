/**
 * Re-export the product capture port types for harness suites (ADR 0020 §b/§c).
 */

export {
  AR_ID_RE,
  arIdFromUri,
  type CapturePassResult,
  type DocumentKind,
  type MetadataCapturePort,
  type PendingUri,
  type PropertyId,
  type PropertyViolation,
} from "@/lib/metadata-capture/port";
