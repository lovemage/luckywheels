import { describe, expect, it } from 'vitest';
import { GOLDEN_SETH } from '../../../src/collector/atg/browser.js';

describe('GOLDEN_SETH.lobbyAlt', () => {
  it.each(['戰神賽特2覺醒之力', '戰神賽特 II', '戰神賽特Ⅱ 覺醒之力'])('符合二代：%s', (alt) => {
    expect(GOLDEN_SETH.lobbyAlt.test(alt)).toBe(true);
  });
  it.each(['戰神賽特', '古神巴風特', '赤三國'])('不符合其他遊戲：%s', (alt) => {
    expect(GOLDEN_SETH.lobbyAlt.test(alt)).toBe(false);
  });
});
