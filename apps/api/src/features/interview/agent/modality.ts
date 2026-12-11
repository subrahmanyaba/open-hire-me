/**
 * InterviewModalityAdapter - the extension point between the transport/medium (chat today, voice or WebRTC video
 * later) and the modality-agnostic LiveInterviewAgent. The agent only ever sees text turns; an adapter converts the
 * medium's input into a normalized candidate turn and renders interviewer turns back into the medium.
 */
import { AppError, ValidationError } from '@platform/shared';

export type InterviewModality = 'CHAT' | 'VOICE' | 'VIDEO_WEBRTC';

export interface IncomingTurn {
  /** Normalized text the agent assesses. */
  content: string;
  /** Medium-specific metadata persisted on InterviewMessage.metadata (e.g. ASR confidence, audio duration). */
  metadata: Record<string, unknown>;
}

export interface OutgoingTurn {
  text: string;
  /** e.g. TTS audio URL, SSML; chat leaves it empty. */
  media?: Record<string, unknown>;
}

export interface InterviewModalityAdapter {
  readonly modality: InterviewModality;
  readonly supportsLatencyTracking: boolean;
  normalizeIncoming(raw: unknown): Promise<IncomingTurn>;
  renderOutgoing(text: string): Promise<OutgoingTurn>;
}

export const MAX_ANSWER_CHARS = 8000;

export class ChatModalityAdapter implements InterviewModalityAdapter {
  readonly modality = 'CHAT' as const;
  readonly supportsLatencyTracking = true;

  async normalizeIncoming(raw: unknown): Promise<IncomingTurn> {
    if (typeof raw !== 'string') throw new ValidationError('content must be a string');
    // Strip control chars (keep newlines/tabs), collapse runaway whitespace.
    // eslint-disable-next-line no-control-regex
    const content = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/[ \t]{2,}/g, ' ').trim();
    if (content.length === 0) throw new ValidationError('content must not be empty');
    if (content.length > MAX_ANSWER_CHARS) throw new ValidationError(`content exceeds ${MAX_ANSWER_CHARS} characters`);
    return { content, metadata: { modality: 'CHAT', rawChars: raw.length } };
  }

  async renderOutgoing(text: string): Promise<OutgoingTurn> {
    return { text };
  }
}

class ModalityNotImplementedError extends AppError {
  constructor(modality: InterviewModality) {
    super('NOT_IMPLEMENTED', `${modality} interview modality is not implemented yet`, 501);
  }
}

/**
 * Extension point: a voice adapter would run streaming ASR (e.g. Whisper/Deepgram) in `normalizeIncoming`,
 * attaching { asrConfidence, audioMs } metadata, and TTS in `renderOutgoing`. The agent is unchanged.
 */
export class VoiceModalityAdapter implements InterviewModalityAdapter {
  readonly modality = 'VOICE' as const;
  readonly supportsLatencyTracking = true;
  async normalizeIncoming(): Promise<IncomingTurn> {
    throw new ModalityNotImplementedError(this.modality);
  }
  async renderOutgoing(): Promise<OutgoingTurn> {
    throw new ModalityNotImplementedError(this.modality);
  }
}

/**
 * Extension point: a WebRTC adapter would terminate the media session (SFU), forward audio to ASR, optionally emit
 * proctoring signals (gaze/second-voice) as integrity metadata, and render the interviewer via TTS/avatar.
 */
export class VideoWebRTCModalityAdapter implements InterviewModalityAdapter {
  readonly modality = 'VIDEO_WEBRTC' as const;
  readonly supportsLatencyTracking = true;
  async normalizeIncoming(): Promise<IncomingTurn> {
    throw new ModalityNotImplementedError(this.modality);
  }
  async renderOutgoing(): Promise<OutgoingTurn> {
    throw new ModalityNotImplementedError(this.modality);
  }
}

export function modalityAdapterFor(modality: string): InterviewModalityAdapter {
  switch (modality) {
    case 'VOICE':
      return new VoiceModalityAdapter();
    case 'VIDEO_WEBRTC':
      return new VideoWebRTCModalityAdapter();
    default:
      return new ChatModalityAdapter();
  }
}
