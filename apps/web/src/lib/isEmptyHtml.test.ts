import { describe, expect, it } from 'vitest';
import { isEmptyHtml } from './isEmptyHtml';

describe('isEmptyHtml', () => {
  it.each(['', '  ', '<p></p>', '<p><br></p>', '<p>&nbsp;</p>', '<ul><li><p> </p></li></ul>'])('%j shows nothing', (html) => {
    expect(isEmptyHtml(html)).toBe(true);
  });
  it.each(['text', '<p>a</p>', '<p><img src="x.png"></p>', '<table><tbody><tr><td></td></tr></tbody></table>', '<hr>', '<p>1 &lt; 2</p>', '<p>a > b'])('%j shows something', (html) => {
    expect(isEmptyHtml(html)).toBe(false);
  });
});
