/**
 * The transient assistant this plugin answers `assistant-request` with,
 * built from config for each allowed call. Vapi runs the number, speech
 * and turn-taking; every caller turn comes back to this plugin as a
 * custom-LLM request, so the agent itself does the talking.
 *
 * Settings that matter and why:
 * - `model.url` is a base URL. Vapi's OpenAI client appends
 *   `/chat/completions`, which is the path the listener serves.
 * - `credentials` carries the agent's `llmKey` as the custom-llm
 *   credential, so the check on that path doesn't depend on an org
 *   credential Vapi may not attach to a URL this answer supplies.
 * - `metadataSendMode: variable` makes each model request carry `call`,
 *   `phoneNumber` and `customer`, which the listener checks again.
 * - No `server`: status updates and the end-of-call report go to the phone
 *   number's Server URL with its saved credential. An assistant `server`
 *   would outrank it.
 * - Recording, packet capture and live listening are off. Live control
 *   stays on, behind the public key, for speaking and hanging up.
 * - Vapi's call logs and transcript are off unless `vapiLogs` keeps them:
 *   the agent's session is the record of the call.
 */

export const MODEL_PATH = '/vapi/llm';
export const MODEL_NAME = 'stratus-agent';
export const PASSCODE_PROMPT = 'Please enter your passcode, then press pound.';

export const assistantFor = (agent, { publicUrl }) => {
  const model = {
    provider: 'custom-llm',
    url: `${publicUrl}${MODEL_PATH}`,
    model: MODEL_NAME,
    metadataSendMode: 'variable',
    timeoutSeconds: agent.timeoutSeconds,
  };
  if (agent.secrets.accessClientId) {
    model.headers = {
      'CF-Access-Client-Id': agent.secrets.accessClientId,
      'CF-Access-Client-Secret': agent.secrets.accessClientSecret,
    };
  }
  const assistant = {
    model,
    credentials: [{ provider: 'custom-llm', apiKey: agent.secrets.llmKey }],
    maxDurationSeconds: agent.maxDurationSeconds,
    backgroundSound: 'off',
    artifactPlan: {
      recordingEnabled: false,
      pcapEnabled: false,
      loggingEnabled: agent.vapiLogs,
      transcriptPlan: { enabled: agent.vapiLogs },
    },
    monitorPlan: { listenEnabled: false, controlEnabled: true, controlAuthenticationEnabled: true },
    serverMessages: ['status-update', 'end-of-call-report'],
  };
  if (agent.voice) {
    assistant.voice = agent.voice;
  }
  if (agent.transcriber) {
    assistant.transcriber = agent.transcriber;
  }
  // When the caller's turn ends and when the agent stops for an
  // interruption are Vapi's to decide; these tune it. Unset, Vapi's defaults hold.
  if (agent.startSpeakingPlan) {
    assistant.startSpeakingPlan = agent.startSpeakingPlan;
  }
  if (agent.stopSpeakingPlan) {
    assistant.stopSpeakingPlan = agent.stopSpeakingPlan;
  }
  if (agent.passcode) {
    // The greeting waits until the code is right; the passcode gate says it.
    assistant.firstMessage = PASSCODE_PROMPT;
    assistant.keypadInputPlan = { enabled: true, delimiters: ['#'], timeoutSeconds: 3 };
  } else if (agent.firstMessage !== undefined) {
    assistant.firstMessage = agent.firstMessage;
  }
  return assistant;
};

/** What a caller not on the list hears before Vapi ends the call. Names no one. */
export const REFUSAL = "Sorry, this line can't take your call.";
