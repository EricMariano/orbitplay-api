import { describe, expect, it } from 'vitest';
import { attachmentDisposition } from './minio-storage.adapter';

describe('attachmentDisposition', () => {
  it('keeps a plain name as is', () => {
    expect(attachmentDisposition('game.zip')).toBe(
      `attachment; filename="game.zip"; filename*=UTF-8''game.zip`,
    );
  });

  it('gives an ASCII fallback and the exact UTF-8 name for anything else', () => {
    expect(attachmentDisposition("Meu Jogo (ção)'v2.zip")).toBe(
      `attachment; filename="Meu_Jogo____o__v2.zip"; ` +
        `filename*=UTF-8''Meu%20Jogo%20%28%C3%A7%C3%A3o%29%27v2.zip`,
    );
  });

  // The name comes from the studio: it must not end the quoted string or the header.
  it.each(['a".zip', 'a\r\nSet-Cookie: x=1.zip', 'a;b=c.zip', 'a\\b.zip'])(
    'cannot break out of the header with %j',
    (name) => {
      const header = attachmentDisposition(name);
      expect(header).not.toMatch(/[\r\n]/);
      expect(header.match(/"/g)).toHaveLength(2);
      expect(header).toMatch(
        /^attachment; filename="[A-Za-z0-9._-]+"; filename\*=UTF-8''[^\s;"]+$/,
      );
    },
  );
});
