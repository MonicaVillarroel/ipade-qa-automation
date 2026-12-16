export {
  Logger,
  logger,
  consoleSink,
  sseSink,
  fileSink,
  filterSink,
  registerBaseSink,
  resetBaseSinks,
  initProcessLogging,
} from "./logger";
export type { FileSinkOptions, ProcessLoggingOptions } from "./logger";
export { redactText, redactValue, redactFields, REDACTED } from "./redact";
