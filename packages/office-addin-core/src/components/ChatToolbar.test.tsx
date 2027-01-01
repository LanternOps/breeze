import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { ChatToolbar } from './ChatToolbar';

afterEach(cleanup);

describe('ChatToolbar', () => {
  it.each([true, false])('the switch says the same when it is on and off (%s), and is ticked when on', (autoApply) => {
    render(
      <ChatToolbar
        writeApproval="allow_auto" autoApply={autoApply} flagged={false} canFlag={false}
        onToggleAuto={() => {}} onFlag={() => {}}
      />,
    );
    const box = screen.getByLabelText('Apply changes without asking') as HTMLInputElement;
    expect(box.checked).toBe(autoApply);
  });
});
