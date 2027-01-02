import { useCallback, useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getMarkRange } from '@tiptap/core';
import type { Editor } from '@tiptap/react';
import { submitOnEnter } from '@/lib/submitOnEnter';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { Dialog } from '../shared/Dialog';

/** What the field starts with when there is no link yet. */
const START = 'https://';
/**
 * http or https with an address behind it, and not a second scheme (pasted
 * behind `START`). Or a variable of a contract template, filled in later.
 */
const ADDRESS = /^(?:https?:\/\/(?!https?:)[^/\s]|\{\{)/i;

type Refusal = 'linkInvalid' | 'linkTooLong';

interface LinkDialogProps {
  current: string | undefined;
  /** Returns why the address is not taken, or null once it is in the text. */
  onSave: (address: string) => Refusal | null;
  onRemove: () => void;
  onClose: () => void;
}

/** Asks for the address of a link. Mounted once per question: what is typed lives in it. */
function LinkDialog({ current, onSave, onRemove, onClose }: LinkDialogProps) {
  const { t } = useTranslation('common');
  const start = current ?? START;
  const [address, setAddress] = useState(start);
  const [refused, setRefused] = useState<Refusal | null>(null);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: address !== start, onClose });
  const id = useId();
  const fieldRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // Selected, so that a pasted address takes the place of what stands there.
    fieldRef.current?.focus();
    fieldRef.current?.select();
  }, []);

  const save = () => {
    const typed = address.trim();
    if (typed === '') return onRemove();
    // One that is stored already may be older than this rule: it is not refused for being looked at.
    setRefused(ADDRESS.test(typed) || typed === current ? onSave(typed) : 'linkInvalid');
  };
  const title = current === undefined ? t('richTextEditor.linkAdd') : t('richTextEditor.linkChange');

  return (
    <>
    <Dialog open onClose={requestClose} title={title} labelledBy={`${id}-title`} maxWidth="md" className="flex max-h-full flex-col p-6">
      <div className="min-h-0 space-y-4 overflow-y-auto p-1" data-testid="link-dialog">
        <h2 id={`${id}-title`} className="text-base font-semibold">{title}</h2>
        <div>
          <label htmlFor={`${id}-address`} className="mb-1 block text-sm font-medium">{t('richTextEditor.linkAddress')}</label>
          <input
            id={`${id}-address`}
            ref={fieldRef}
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={address}
            onChange={(e) => {
              setAddress(e.target.value);
              setRefused(null);
            }}
            onKeyDown={submitOnEnter(true, save)}
            aria-invalid={refused !== null || undefined}
            aria-describedby={refused ? `${id}-refused` : undefined}
            data-testid="link-dialog-address"
            className={`w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${refused ? 'border-destructive' : ''}`}
          />
          {refused && <p id={`${id}-refused`} role="alert" className="mt-1 text-xs text-destructive-ink">{refused === 'linkTooLong' ? t('richTextEditor.linkTooLong') : t('richTextEditor.linkInvalid')}</p>}
        </div>
      </div>
      <div className="mt-6 flex shrink-0 flex-wrap justify-end gap-3">
        {current !== undefined && (
          <button type="button" onClick={onRemove} data-testid="link-dialog-remove" className="mr-auto rounded-md border px-4 py-2 text-sm font-medium text-destructive-ink hover:bg-muted">
            {t('richTextEditor.linkRemove')}
          </button>
        )}
        <button type="button" onClick={requestClose} className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted">
          {t('actions.cancel')}
        </button>
        <button type="button" onClick={save} data-testid="link-dialog-save" className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90">
          {t('actions.save')}
        </button>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}

/** The address of the first link anywhere in the text. */
function firstHref(editor: Editor): string | undefined {
  let href: string | undefined;
  editor.state.doc.descendants((node) => {
    href ??= node.marks.find((mark) => mark.type.name === 'link')?.attrs.href as string | undefined;
    return href === undefined;
  });
  return href;
}

/** The address of the link that `extendMarkRange` would extend to: also one right beside the cursor. */
function hrefAtSelection(editor: Editor): string | undefined {
  const marked = editor.getAttributes('link').href as string | undefined;
  if (marked !== undefined) return marked;
  const { doc, schema, selection: { $from, from, to } } = editor.state;
  const range = getMarkRange($from, schema.marks.link!);
  if (!range || range.from > from || range.to < to) return undefined;
  return doc.nodeAt(range.from)?.marks.find((mark) => mark.type.name === 'link')?.attrs.href as string | undefined;
}

/** The page behind the window has keys of its own (Alt and an arrow in a quote). */
const keepKeys = (e: KeyboardEvent) => {
  if (!e.ctrlKey && !e.metaKey) e.stopPropagation();
};

interface LinkDialogOptions {
  isAllowed: (address: string) => boolean;
  /** The link goes on the whole text, not on the marked words or the link under the cursor. */
  wholeText?: boolean;
}

/**
 * The link button of a text editor. The editor keeps its selection while the
 * window is open, so the link lands on what was marked before.
 *
 * `open` also means that the text is still being worked on: put `holdBlur` on
 * the element around the editor and render `linkDialog` in it, so that a page
 * that saves when the editor is left does not save for a trip to this window,
 * and take no new text from outside until it is closed.
 */
export function useLinkDialog(editor: Editor | null, { isAllowed, wholeText = false }: LinkDialogOptions): {
  open: boolean;
  openLink: () => void;
  holdBlur: (e: FocusEvent) => void;
  linkDialog: ReactNode;
} {
  const [question, setQuestion] = useState<{ current: string | undefined } | null>(null);
  // Read in a blur that comes before the render.
  const openRef = useRef(false);

  const holdBlur = useCallback((e: FocusEvent) => {
    if (openRef.current) e.stopPropagation();
  }, []);

  const close = () => setQuestion(null);
  // Only once the window is gone: until the text has the focus again, a blur is still part of the trip.
  useEffect(() => {
    if (question || !openRef.current) return;
    if (editor && !editor.isDestroyed) editor.view.focus();
    openRef.current = false;
  }, [question, editor]);
  const onTarget = (e: Editor) => (wholeText ? e.chain().selectAll() : e.chain().extendMarkRange('link'));

  return {
    open: question !== null,
    openLink: () => {
      if (!editor) return;
      openRef.current = true;
      // From the keyboard the button has the focus; the window gives it back to what has it now.
      editor.view.focus();
      setQuestion({ current: wholeText ? firstHref(editor) : hrefAtSelection(editor) });
    },
    holdBlur,
    linkDialog: editor && question && (
      <div className="contents" onKeyDown={keepKeys}>
        <LinkDialog
          current={question.current}
          onClose={close}
          onRemove={() => {
            onTarget(editor).unsetLink().run();
            close();
          }}
          onSave={(href) => {
            // What the sanitizer on the server would strip (mailto:, tel:, javascript: …) is said here.
            if (!isAllowed(href)) return 'linkInvalid';
            onTarget(editor).setLink({ href }).run();
            // An editor with a length limit takes a change back that goes over it.
            if (wholeText && !editor.isEmpty && firstHref(editor) !== href) return 'linkTooLong';
            close();
            return null;
          }}
        />
      </div>
    ),
  };
}
