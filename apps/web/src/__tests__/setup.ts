import '@testing-library/jest-dom';
import '@/lib/i18n';

// jsdom has no scrolling implementation. A server-render test has no window at all.
if (typeof window !== 'undefined') window.scrollTo = () => {};
