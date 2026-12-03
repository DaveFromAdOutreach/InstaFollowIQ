/*
 * InstaFollowIQ: DOM heuristics.
 *
 * Instagram's markup uses generated class names that change often, so nothing
 * here depends on classes. A comment author is recognised by structure:
 *
 *   1. it is a link to "/<username>/" whose visible text is exactly that
 *      username (this rules out avatar links, which hold an <img>, and
 *      @mentions, whose text starts with "@");
 *   2. walking up from the link, the first ancestor that contains a <time>
 *      *after* the link (the comment's "3d" timestamp) has no other such
 *      username link between the two.
 *
 * Rule 2 keeps the post header ("username • Follow") out: the next timestamp
 * after it belongs to the caption, and the caption author's link sits in
 * between. It also works whether Instagram puts the timestamp beside the
 * name or in a footer under the comment text.
 */
(function (root) {
  'use strict';

  const IFIQ = (root.IFIQ = root.IFIQ || {});

  const MAX_DEPTH = 12;
  const FOLLOWING = 4; // Node.DOCUMENT_POSITION_FOLLOWING
  const BADGE_CLASS = 'ifiq-badge';
  const SKIP_TEXT_IN = 'svg, style, script, .' + BADGE_CLASS;

  /** Visible text of a link, ignoring SVG <title>s such as "Verified". */
  function linkText(anchor) {
    const doc = anchor.ownerDocument;
    const walker = doc.createTreeWalker(anchor, 4 /* NodeFilter.SHOW_TEXT */);
    let text = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (parent && parent !== anchor && parent.closest(SKIP_TEXT_IN)) continue;
      text += node.nodeValue;
    }
    return text;
  }

  /** Username if this is a text link to a profile showing that username. */
  function profileLinkUsername(anchor) {
    const username = IFIQ.usernameFromHref(anchor.getAttribute('href'));
    if (!username) return null;
    if (anchor.querySelector('img, video, canvas')) return null;
    const text = linkText(anchor).replace(/\s+/g, '').toLowerCase();
    return text === username ? username : null;
  }

  function firstTimeAfter(container, anchor) {
    const times = container.getElementsByTagName('time');
    for (let i = 0; i < times.length; i++) {
      if (anchor.compareDocumentPosition(times[i]) & FOLLOWING) return times[i];
    }
    return null;
  }

  function authorLinkBetween(container, anchor, time) {
    const links = container.querySelectorAll('a[href]');
    for (let i = 0; i < links.length; i++) {
      const link = links[i];
      if (link === anchor || !(anchor.compareDocumentPosition(link) & FOLLOWING)) continue;
      if (time.compareDocumentPosition(link) & FOLLOWING) break; // past the timestamp
      if (link.contains(time)) continue; // the timestamp's own permalink
      if (profileLinkUsername(link)) return true;
    }
    return false;
  }

  /** True if the link is the author name of a comment (or of the caption). */
  function isCommentAuthorLink(anchor) {
    let el = anchor.parentElement;
    for (let depth = 0; el && depth < MAX_DEPTH; depth++, el = el.parentElement) {
      if (el.tagName === 'BODY' || el.tagName === 'HTML') return false;
      const time = firstTimeAfter(el, anchor);
      if (!time) continue;
      return !authorLinkBetween(el, anchor, time);
    }
    return false;
  }

  /** All comment-author links under root, as [{ anchor, username }]. */
  function findCommentAuthorLinks(rootNode, skip) {
    const found = [];
    const anchors = rootNode.querySelectorAll('a[href]');
    for (let i = 0; i < anchors.length; i++) {
      const anchor = anchors[i];
      if (skip && skip(anchor)) continue;
      const username = profileLinkUsername(anchor);
      if (!username || !isCommentAuthorLink(anchor)) continue;
      found.push({ anchor, username });
    }
    return found;
  }

  IFIQ.dom = { BADGE_CLASS, linkText, profileLinkUsername, isCommentAuthorLink, findCommentAuthorLinks };
})(typeof globalThis !== 'undefined' ? globalThis : this);
