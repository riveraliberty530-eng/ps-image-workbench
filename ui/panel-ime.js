'use strict';

// The browser owns preedit and candidate selection. Recover only a confirmed
// candidate whose original textarea range still has its old text or preedit.
function bindPanelDraft(field, changed, draftIdentity) {
  let composing = null, pending = null, repaired = null, editing = false;
  let endedAt = -Infinity;

  function neutralFocus(node) {
    return !node || node === document.body || node === document.documentElement;
  }
  function sameCommit(event, edit) {
    return event && event.data === edit.text && (event.isComposing ||
      ['insertText', 'insertCompositionText', 'insertFromComposition'].includes(event.inputType));
  }
  function currentTarget(edit) {
    const focus = document.activeElement;
    return edit.identity === draftIdentity() && (focus === field || neutralFocus(focus)) &&
      field.getClientRects().length && !field.disabled && !field.readOnly;
  }
  function recover(edit) {
    if (pending !== edit) return;
    pending = null;
    if (!currentTarget(edit)) return;
    const current = field.value, stop = current.length - edit.right.length;
    const known = current === edit.original || current === edit.left + edit.right ||
      (edit.preedit !== null && current === edit.left + edit.preedit + edit.right) ||
      (current === edit.inline && current.startsWith(edit.left) && current.endsWith(edit.right));
    if (current === edit.expected || !known || stop < edit.start ||
        field.selectionStart < edit.start || field.selectionEnd > stop ||
        (field.maxLength >= 0 && edit.expected.length > field.maxLength)) {
      changed();
      return;
    }
    editing = true;
    try {
      if (document.activeElement === field && document.hasFocus()) {
        field.setSelectionRange(edit.start, stop);
        // A native editing command preserves the textarea's undo history.
        try { document.execCommand('insertText', false, edit.text); } catch (ignored) {}
      }
      if (field.value === current) {
        field.setRangeText(edit.text, edit.start, stop, 'end');
        field.dispatchEvent(new Event('input', {bubbles:true}));
      }
    } finally { editing = false; }
    if (field.value === edit.expected) {
      repaired = edit;
      // A late CEF insertion can still follow the repair. A new user action
      // clears this guard immediately, including a second identical candidate.
      setTimeout(() => { if (repaired === edit) repaired = null; }, 350);
    }
    changed();
  }

  field.addEventListener('compositionstart', () => {
    pending = repaired = null;
    const original = field.value, start = field.selectionStart, end = field.selectionEnd;
    composing = {identity:draftIdentity(), original, start, left:original.slice(0, start),
      right:original.slice(end), preedit:null, inline:null};
  });
  field.addEventListener('compositionupdate', event => {
    if (composing) composing.preedit = event.data;
  });
  field.addEventListener('compositionend', event => {
    const edit = composing;
    composing = null;
    endedAt = Date.now();
    if (!edit || edit.identity !== draftIdentity()) return;
    if (!event.data) { changed(); return; }
    edit.text = event.data.replace(/\r\n?/g, '\n');
    edit.expected = edit.left + edit.text + edit.right;
    if (field.value === edit.expected) { changed(); return; }
    pending = edit;
    setTimeout(() => recover(edit), 32);
  });
  field.addEventListener('beforeinput', event => {
    const edit = repaired;
    if (!edit || !event.cancelable || !sameCommit(event, edit) || !currentTarget(edit)) return;
    const caret = edit.start + edit.text.length;
    if (field.value === edit.expected && field.selectionStart === caret && field.selectionEnd === caret) {
      event.preventDefault();
      repaired = null;
    }
  });
  field.oninput = event => {
    if (editing) return;
    if (composing) {
      if (event && (event.isComposing || event.inputType === 'insertCompositionText')) composing.inline = field.value;
      return;
    }
    if (pending && field.value !== pending.expected && sameCommit(event, pending)) return;
    pending = null;
    const edit = repaired;
    repaired = null;
    if (edit && sameCommit(event, edit) && currentTarget(edit)) {
      const firstEnd = edit.start + edit.text.length, secondEnd = firstEnd + edit.text.length;
      if (field.value === edit.left + edit.text + edit.text + edit.right &&
          field.selectionStart === secondEnd && field.selectionEnd === secondEnd) {
        field.setRangeText('', firstEnd, secondEnd, 'end');
      }
    }
    changed();
  };
  field.addEventListener('keydown', () => { repaired = null; });
  field.addEventListener('mousedown', () => { repaired = null; });
  field.onkeyup = () => { if (!composing) endedAt = -Infinity; };
  field.onblur = event => {
    if (!neutralFocus(event.relatedTarget) && event.relatedTarget !== field) {
      composing = pending = repaired = null;
      endedAt = -Infinity;
    }
  };
  return event => Boolean(composing || event.isComposing || event.keyCode === 229 ||
    event.key === 'Process' || Date.now() - endedAt < 100);
}
