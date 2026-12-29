import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import ReactMarkdown from 'react-markdown';
import type { WispMention } from '@breeze/shared';
import { mentionIndex, rehypeMentions, splitByMentions } from './mentionIndex';

const mention = (name: string, over: Partial<WispMention> = {}): WispMention => ({
  name, kind: 'device', id: 'd1', href: '/devices/d1', label: name, status: 'online', ...over,
});
const FS = mention('NW-FS-01');
const TICKET = mention('T-2026-0001', { kind: 'ticket', id: 't1', href: '/tickets/t1', status: 'new' });

describe('splitByMentions', () => {
  it('cuts text into plain parts and mentions, in order', () => {
    expect(splitByMentions('NW-FS-01 is behind T-2026-0001.', mentionIndex([FS, TICKET])))
      .toEqual([FS, ' is behind ', TICKET, '.']);
  });

  it('never links part of a longer name', () => {
    expect(splitByMentions('NW-FS-011 and XNW-FS-01', mentionIndex([FS]))).toEqual(['NW-FS-011 and XNW-FS-01']);
  });

  it('prefers the longer of two names that start alike', () => {
    const long = mention('Northwind Dental', { kind: 'organization', id: 'o1' });
    const short = mention('Northwind', { kind: 'organization', id: 'o2' });
    expect(splitByMentions('Northwind Dental', mentionIndex([short, long]))).toEqual([long]);
  });

  it('treats a name as text, not as a pattern', () => {
    expect(splitByMentions('PCx1', mentionIndex([mention('PC.1')]))).toEqual(['PCx1']);
  });

  it('returns the text whole when nothing is known', () => {
    expect(splitByMentions('NW-FS-01', mentionIndex([]))).toEqual(['NW-FS-01']);
  });
});

describe('rehypeMentions', () => {
  const show = (content: string) => render(
    <ReactMarkdown rehypePlugins={[[rehypeMentions, mentionIndex([FS, TICKET])]]}>{content}</ReactMarkdown>,
  );

  it('links a name in prose, in bold and in inline code', () => {
    show('NW-FS-01, **NW-FS-01** and `NW-FS-01`');
    const links = screen.getAllByRole('link', { name: 'NW-FS-01' });
    expect(links).toHaveLength(3);
    for (const link of links) expect(link).toHaveAttribute('href', '/devices/d1');
  });

  it('leaves a code block and an existing link alone', () => {
    show('```\nping NW-FS-01\n```\n\n[NW-FS-01](https://example.com)');
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', 'https://example.com');
  });
});
