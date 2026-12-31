(function () {
  // Same-page history claims: the first popstate listener on window, so a page
  // can take Back / Forward between two of its own entries (a ticket opened
  // from the tickets board) before Astro's <ClientRouter /> does.
  //
  // The router treats every popstate onto an entry with state as a
  // navigation. For a step that stays on the same page it only skips the
  // re-fetch when the location it last moved to carries a hash
  // (astro dist/transitions/router.js, transition()); otherwise it re-fetches
  // the page and swaps it in, remounting every island and losing their state.
  //
  // Chromium runs window listeners in registration order, capture or not, so
  // a listener an island adds always runs after the router's, too late to
  // stop it. This classic script runs while the document is parsed, before
  // the router module, so its listener runs first. An island registers a
  // claim (lib/samePageHistory.ts); a claim that returns true has handled the
  // step, and the router and every later listener never see it. Claims are
  // asked in the order they were made; one made with `first` goes ahead of
  // them (the question about unsaved work, lib/unsavedWork.ts: a step that is
  // taken back must reach no other claim, and neither must the way back).
  //
  // Loaded by every layout that renders <ClientRouter />: the router is
  // installed by the first page a session loads (often /login, which then
  // soft-navigates in), and a script that first runs after a soft swap would
  // register behind it.
  //
  // `claimHash` is the same for `hashchange`: the question about typed text has
  // to come before the listener that shows the other tab, or the text is gone.
  if (window.__breezeSamePageHistory) return;
  function claimsOf(type) {
    var claims = [];
    window.addEventListener(
      type,
      function (event) {
        var current = claims.slice();
        for (var i = 0; i < current.length; i++) {
          var handled = false;
          try {
            handled = current[i](event) === true;
          } catch (err) {
            console.error('[same-page-history] A claim failed:', err);
          }
          if (handled) {
            event.stopImmediatePropagation();
            return;
          }
        }
      },
      true
    );
    return function (fn, options) {
      if (options && options.first) claims.unshift(fn);
      else claims.push(fn);
      return function () {
        var index = claims.indexOf(fn);
        if (index >= 0) claims.splice(index, 1);
      };
    };
  }
  window.__breezeSamePageHistory = {
    claim: claimsOf('popstate'),
    claimHash: claimsOf('hashchange'),
  };
})();
