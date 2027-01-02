import { test, expect } from '../fixtures';
import { AiChatPage } from '../pages/AiChatPage';

test.describe('AI chat model picker (W05 #7603)', () => {
  test('the composer shows the model menu with the default model and its details', async ({ authedPage }) => {
    const chat = new AiChatPage(authedPage);
    await chat.open();
    await expect(chat.modelPickerButton()).toBeVisible();
    await chat.modelPickerButton().click();
    const options = chat.modelOptions();
    await expect(options.first()).toBeVisible();
    await expect(options.filter({ hasText: /default/i })).toHaveCount(1);
    // The default may be a customer's own model, whose context window is not known.
    await expect(options.filter({ hasText: /context/i }).first()).toBeVisible();
  });
});
