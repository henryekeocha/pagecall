export interface Env {
  INCIDENT_ROOM: DurableObjectNamespace;
  CALLER_MEMORY: DurableObjectNamespace;
  CONTROL_PLANE: DurableObjectNamespace;
  ASSETS?: Fetcher;

  PUBLIC_BASE_URL?: string;
  K8S_MODE?: string;
  K8S_NAMESPACE?: string;
  K8S_DEPLOYMENT?: string;
  K8S_API_URL?: string;
  TWILIO_VALIDATE_SIGNATURE?: string;
  MAX_CALL_DURATION_SEC?: string;
  POSTMORTEM_SMS_ENABLED?: string;
  LLM_PROVIDER?: string;
  LLM_MODEL?: string;
  TTS_PROVIDER?: string;
  TTS_VOICE?: string;
  ALLOWED_PHONE_NUMBERS?: string;
  RATE_LIMIT_TRIGGER_PER_HOUR?: string;
  RATE_LIMIT_CALLS_PER_HOUR?: string;

  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_PHONE_NUMBER?: string;
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  K8S_BEARER_TOKEN?: string;
  TRIGGER_API_KEY?: string;
  SIMULATOR_SECRET?: string;
}
