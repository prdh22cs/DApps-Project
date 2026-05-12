import { contentTypeFromString, type ContentCodec, type EncodedContent } from '@xmtp/content-type-primitives';

export type TypingIndicator = {
  status: 'typing';
};

export const ContentTypeTypingIndicator = contentTypeFromString('xmtp.org/typingIndicator:1.0');

export class TypingIndicatorCodec implements ContentCodec<TypingIndicator> {
  contentType = ContentTypeTypingIndicator;

  encode(content: TypingIndicator): EncodedContent {
    return {
      type: this.contentType,
      parameters: {},
      fallback: 'User is typing...',
      content: new TextEncoder().encode(JSON.stringify(content)),
    };
  }

  decode(content: EncodedContent): TypingIndicator {
    try {
      const decoded = JSON.parse(new TextDecoder().decode(content.content)) as TypingIndicator;
      return decoded.status === 'typing' ? decoded : { status: 'typing' };
    } catch {
      return { status: 'typing' };
    }
  }

  fallback() {
    return 'User is typing...';
  }

  shouldPush() {
    return false;
  }
}
