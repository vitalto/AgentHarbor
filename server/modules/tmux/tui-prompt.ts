export type TuiPromptOption = {
  label: string;
  detail: string | null;
  selected: boolean;
  /** AskUserQuestion's "Type something." slot: an inline text field, not a choice. */
  freeText: boolean;
  /** A multi-select question's checkbox (Enter toggles it); null for an option without one. */
  checked: boolean | null;
  /** The "Submit"/"Next" row under a multi-select question's options, which confirms the ticked ones. */
  confirmsSelection: boolean;
};

export type TuiPrompt = {
  /** Identifies the visible Codex question and choices so a stale browser cannot answer the next question. */
  codexQuestionId?: string;
  /** Codex overlays this decision on the composer when reopening a thread with a paused Goal. */
  codexGoalResume?: true;
  /** Deadline for a Codex PermissionRequest whose response goes to the hook process. */
  approvalExpiresAt?: number;
  /** Generation, native request and visible selection bound to this OpenCode control. */
  openCodeDialogId?: string;
  /** The line asking the user something, or the whole dialog text when no line is a question. */
  question: string;
  /** Dialog text above the options (title, command, diff preview), top to bottom. */
  body: string[];
  options: TuiPromptOption[];
  /** AskUserQuestion's tab bar is shown: ←/→ switch between its questions and the review step. */
  questionTabs: boolean;
  /**
   * The model-safeguard "Session paused" dialog (Opus 5.5 stopped the turn and
   * offers to switch models). Unlike a real question it is safe to answer
   * automatically: the monitor picks the first option on a timer so the agent
   * is not blocked invisibly.
   */
  safeguardPause: boolean;
  /**
   * The preview box AskUserQuestion draws beside its options when they carry a
   * `preview`; it shows the option under the preview marker. Empty otherwise.
   */
  preview: string[];
  /**
   * Claude waits on a dialog this parser does not recognise. `body` then holds
   * the bottom of the screen and there are no options: the user answers with raw keys.
   */
  unreadable: boolean;
};

const MENU_FOOTER = /Esc to cancel|Enter to confirm|Enter to select/;
const DIALOG_BORDER = /^\s*─{10,}\s*$/;
const ANY_RULE = /^\s*[─━╌]{10,}\s*$/;
const NUMBERED_OPTION = /^(\s*)(?:([>❯›])\s*)?(\d+)\.\s+(.*)$/;
const CURSOR_LINE = /^(\s*)([>❯›])(\s+)(\S.*)$/;
const FOOTER_SEARCH_DEPTH = 4;
/** A multi-select question draws it without the period. */
const FREE_TEXT_PLACEHOLDER = /^Type something\.?$/;
const CHECKBOX_LABEL = /^\[([ √✓])\]\s+(.*)$/;
const CHECKBOX_OPTION_LINE = /^\s*(?:[>❯›]\s*)?\d+\.\s+\[[ √✓]\]\s/;
/** Unnumbered; "Next" while more questions follow, "Submit" on the last one. */
const CONFIRM_ROW = /^\s*(?:([>❯›])\s*)?(Submit|Next)\s*$/;
/** The preview layout leaves "Chat about this" unnumbered (the plain layout numbers it). */
const UNNUMBERED_CHAT_ROW = /^\s*(?:([>❯›])\s*)?(Chat about this)\s*$/;
const PREVIEW_BOX_TOP = /┌─+┐\s*$/;
const PREVIEW_BOX_EDGE = /^[┌│└]/;
const PREVIEW_BOX_CONTENT = /^│ ?(.*?)\s*│\s*$/;

function leadingSpaces(line: string): number {
  return line.length - line.trimStart().length;
}

function lastNonEmptyIndex(lines: string[]): number {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].trim()) {
      return index;
    }
  }
  return -1;
}

/** The footer's first line: a narrow window wraps the preview layout's long footer onto a second line. */
function findFooter(lines: string[]): number {
  const last = lastNonEmptyIndex(lines);
  for (let index = last; index >= 0 && index >= last - FOOTER_SEARCH_DEPTH; index -= 1) {
    if (MENU_FOOTER.test(lines[index])) {
      let first = index;
      while (first > 0 && MENU_FOOTER.test(lines[first - 1])) {
        first -= 1;
      }
      return first;
    }
  }
  return -1;
}

/** AskUserQuestion's tab bar with several questions: `←  [×] Q1  [ ] Q2  √ Submit  →`. */
const QUESTION_SET_TABS = /^\s*←\s.*\bSubmit\s+→$/;

/** The title line of the model-safeguard dialog ("Opus 5.5's safeguards flagged this session"). */
const SAFEGUARD_TITLE = /^\s*Session paused\s*$/;
/** A safeguard title must sit this few lines under the dialog's top rule to count. */
const SAFEGUARD_TITLE_DEPTH = 3;

/**
 * End of the safeguard "Session paused" dialog: the line just past its last
 * numbered option. Unlike other menus it draws no key-hint footer and may be
 * followed by a status line ("Waiting for API response…"), so it is anchored on
 * its title under a dialog rule instead. -1 when no such dialog is open.
 */
function findSafeguardMenuEnd(lines: string[]): number {
  const titleIndex = lines.findIndex((line) => SAFEGUARD_TITLE.test(line));
  if (titleIndex < 0) {
    return -1;
  }
  let hasRuleAbove = false;
  for (let index = titleIndex - 1; index >= 0 && index >= titleIndex - SAFEGUARD_TITLE_DEPTH; index -= 1) {
    if (DIALOG_BORDER.test(lines[index])) {
      hasRuleAbove = true;
      break;
    }
  }
  if (!hasRuleAbove) {
    return -1;
  }
  let lastOption = -1;
  for (let index = titleIndex + 1; index < lines.length; index += 1) {
    if (NUMBERED_OPTION.test(lines[index])) {
      lastOption = index;
    }
  }
  return lastOption > titleIndex ? lastOption + 1 : -1;
}

/**
 * Index of the menu's key-hint footer, or — for the question set's review step
 * ("Ready to submit your answers?"), which draws no footer — the line just
 * below its last option. -1 when no menu is open.
 */
function findMenuEnd(lines: string[]): number {
  const footer = findFooter(lines);
  if (footer >= 0) {
    return footer;
  }
  const safeguard = findSafeguardMenuEnd(lines);
  if (safeguard >= 0) {
    return safeguard;
  }
  const last = lastNonEmptyIndex(lines);
  if (last < 0 || !NUMBERED_OPTION.test(lines[last])) {
    return -1;
  }
  if (hasReviewTitleAboveOptions(lines, last)) {
    return last + 1;
  }
  let dialogTop = last - 1;
  while (dialogTop >= 0 && !DIALOG_BORDER.test(lines[dialogTop])) {
    dialogTop -= 1;
  }
  return dialogTop >= 0 && QUESTION_SET_TABS.test(lines[dialogTop + 1] ?? '') ? last + 1 : -1;
}

/** The question set's review step asks this right above its "Submit answers" / "Cancel" options. */
const REVIEW_TITLE = /^\s*Ready to submit your answers\?\s*$/;

/**
 * A review step listing several long questions is taller than an 80x24 window:
 * its top rule and tab bar scroll off, and only this title stays recognisable.
 */
function hasReviewTitleAboveOptions(lines: string[], lastOptionIndex: number): boolean {
  let index = lastOptionIndex;
  while (index >= 0 && (NUMBERED_OPTION.test(lines[index]) || !lines[index].trim())) {
    index -= 1;
  }
  return index >= 0 && REVIEW_TITLE.test(lines[index]);
}

/** Joins a wrapped continuation onto text; a line that filled the screen was hard-wrapped mid-word. */
function appendWrapped(text: string, previousLine: string, continuation: string, screenWidth: number): string {
  const separator = previousLine.length >= screenWidth - 1 ? '' : ' ';
  return `${text}${separator}${continuation.trim()}`;
}

type PreviewSplit = {
  /** The screen with the preview column cut off, so the options read as in the plain layout. */
  lines: string[];
  preview: string[];
};

/**
 * AskUserQuestion with `preview`s draws the options in a narrow left column and
 * the focused option's preview in a box to their right, on the same rows; the
 * options then show no descriptions and no "Type something." slot. Null when
 * the menu has no such box.
 */
function splitPreviewColumn(lines: string[], footerIndex: number): PreviewSplit | null {
  let boxTop = -1;
  // The dialog's own rules: one over "Chat about this", one on top of the dialog.
  let rulesLeft = 2;
  for (let index = footerIndex - 1; index >= 0 && rulesLeft > 0; index -= 1) {
    if (DIALOG_BORDER.test(lines[index])) {
      rulesLeft -= 1;
    } else if (PREVIEW_BOX_TOP.test(lines[index]) && NUMBERED_OPTION.test(lines[index])) {
      boxTop = index;
      break;
    }
  }
  if (boxTop < 0) {
    return null;
  }
  const column = lines[boxTop].indexOf('┌');
  const preview: string[] = [];
  const split = lines.map((line, index) => {
    if (index < boxTop || index >= footerIndex || line.length <= column || ANY_RULE.test(line)) {
      return line;
    }
    const content = PREVIEW_BOX_EDGE.test(line.slice(column)) ? PREVIEW_BOX_CONTENT.exec(line.slice(column)) : null;
    if (content) {
      preview.push(content[1]);
    }
    // Rows that only continue the right column (the "Notes: press n" hint) fall away with it.
    return line.slice(0, column).trimEnd();
  });
  return { lines: split, preview };
}

type OptionBlock = {
  options: TuiPromptOption[];
  topIndex: number;
  /**
   * The last answer above the rule that sets off "Chat about this": AskUserQuestion's text field,
   * whose label is whatever was typed into it. -1 for menus without that rule.
   */
  freeTextSlotIndex: number;
};

function readNumberedOptions(lines: string[], footerIndex: number, screenWidth: number, previewLayout: boolean): OptionBlock | null {
  type RawOption = {
    number: number;
    lines: string[];
    selected: boolean;
    firstLine: string;
    index: number;
    aboveRule: boolean;
    confirmLabel: string | null;
    chatLabel: string | null;
  };
  const found: RawOption[] = [];
  let continuation: string[] = [];
  let crossedRule = false;
  const hasCheckboxes = lines.slice(0, footerIndex).some((line) => CHECKBOX_OPTION_LINE.test(line));

  for (let index = footerIndex - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.trim()) {
      continue;
    }
    if (ANY_RULE.test(line)) {
      crossedRule = found.length > 0;
      continue;
    }
    const confirm = hasCheckboxes ? CONFIRM_ROW.exec(line) : null;
    if (confirm) {
      found.unshift({
        number: -1, lines: [], selected: Boolean(confirm[1]), firstLine: line, index, aboveRule: crossedRule, confirmLabel: confirm[2], chatLabel: null,
      });
      continuation = [];
      continue;
    }
    const chat = previewLayout && found.length === 0 ? UNNUMBERED_CHAT_ROW.exec(line) : null;
    if (chat) {
      found.unshift({
        number: -1, lines: [], selected: Boolean(chat[1]), firstLine: line, index, aboveRule: false, confirmLabel: null, chatLabel: chat[2],
      });
      continue;
    }
    const match = NUMBERED_OPTION.exec(line);
    if (match) {
      found.unshift({
        number: Number(match[3]), lines: continuation, selected: Boolean(match[2]), firstLine: line, index, aboveRule: crossedRule, confirmLabel: null, chatLabel: null,
      });
      continuation = [];
      if (match[3] === '1') {
        break;
      }
      continue;
    }
    if (found.length === 0 && leadingSpaces(line) < 3) {
      return null;
    }
    if (leadingSpaces(line) >= 3) {
      continuation.unshift(line);
      continue;
    }
    break;
  }

  if (found.length < 2 || found[0].number !== 1) {
    return null;
  }
  // The preview layout keeps its marker on the previewed option while the cursor sits on "Chat about this".
  found.filter((raw) => raw.selected).slice(0, -1).forEach((raw) => {
    raw.selected = false;
  });

  const options = found.map((raw): TuiPromptOption => {
    if (raw.confirmLabel) {
      return { label: raw.confirmLabel, detail: null, selected: raw.selected, freeText: false, checked: null, confirmsSelection: true };
    }
    if (raw.chatLabel) {
      return { label: raw.chatLabel, detail: null, selected: raw.selected, freeText: false, checked: null, confirmsSelection: false };
    }
    const numberedLabel = NUMBERED_OPTION.exec(raw.firstLine)?.[4]?.trim() ?? '';
    const checkbox = CHECKBOX_LABEL.exec(numberedLabel);
    const label = checkbox ? checkbox[2] : numberedLabel;
    let detail: string | null = null;
    let previousLine = raw.firstLine;
    let labelText = label;
    for (const continuationLine of raw.lines) {
      // The preview layout's left column has no descriptions: every continuation is the wrapped label.
      if (previewLayout || (detail === null && previousLine.length >= screenWidth - 12)) {
        labelText = appendWrapped(labelText, previousLine, continuationLine, screenWidth);
      } else {
        detail = detail === null ? continuationLine.trim() : appendWrapped(detail, previousLine, continuationLine, screenWidth);
      }
      previousLine = continuationLine;
    }
    return {
      label: labelText, detail, selected: raw.selected, freeText: false, checked: checkbox ? checkbox[1] !== ' ' : null, confirmsSelection: false,
    };
  });
  let freeTextSlotIndex = previewLayout ? -1 : found.length - 1;
  while (freeTextSlotIndex >= 0 && (!found[freeTextSlotIndex].aboveRule || found[freeTextSlotIndex].confirmLabel)) {
    freeTextSlotIndex -= 1;
  }
  return { options, topIndex: found[0].index, freeTextSlotIndex };
}

function readCursorOptions(lines: string[], footerIndex: number): OptionBlock | null {
  let cursorIndex = -1;
  let textColumn = -1;
  for (let index = footerIndex - 1; index >= 0 && index >= footerIndex - 12; index -= 1) {
    const match = CURSOR_LINE.exec(lines[index]);
    if (match) {
      cursorIndex = index;
      textColumn = match[1].length + match[2].length + match[3].length;
      break;
    }
  }
  if (cursorIndex < 0) {
    return null;
  }

  const isOptionLine = (index: number) =>
    index === cursorIndex
    || (lines[index].trim() !== '' && leadingSpaces(lines[index]) === textColumn)
    || CURSOR_LINE.test(lines[index]);

  let top = cursorIndex;
  while (top - 1 >= 0 && isOptionLine(top - 1)) {
    top -= 1;
  }
  let bottom = cursorIndex;
  while (bottom + 1 < footerIndex && isOptionLine(bottom + 1)) {
    bottom += 1;
  }
  if (bottom === top) {
    return null;
  }

  const options: TuiPromptOption[] = [];
  for (let index = top; index <= bottom; index += 1) {
    const cursor = CURSOR_LINE.exec(lines[index]);
    options.push({
      label: (cursor ? cursor[4] : lines[index]).trim(), detail: null, selected: index === cursorIndex, freeText: false, checked: null, confirmsSelection: false,
    });
  }
  return { options, topIndex: top, freeTextSlotIndex: -1 };
}

/**
 * Claude Code 2.1.312 draws a long AskUserQuestion question as a quote: every
 * line it wraps onto starts with this bar. A preview box's rows also start with
 * `│` but close with one too.
 */
const QUOTED_LINE = /^\s*│ ?(.*?)\s*$/;
const BOXED_LINE = /│\s*$/;

function readQuotedText(line: string): string | null {
  if (BOXED_LINE.test(line)) {
    return null;
  }
  return QUOTED_LINE.exec(line)?.[1] ?? null;
}

function readBody(lines: string[], optionsTopIndex: number): string[] {
  let top = optionsTopIndex;
  while (top > 0 && !DIALOG_BORDER.test(lines[top - 1])) {
    top -= 1;
  }
  const body: string[] = [];
  let insideQuote = false;
  for (const line of lines.slice(top, optionsTopIndex)) {
    if (!line.trim() || ANY_RULE.test(line)) {
      insideQuote = false;
      continue;
    }
    const quoted = readQuotedText(line)?.trim() ?? null;
    // A quote wraps at word boundaries, so even a line that fills the screen continues after a space.
    if (quoted !== null && insideQuote) {
      body[body.length - 1] = `${body[body.length - 1]} ${quoted}`;
    } else {
      body.push(quoted ?? line.trim());
    }
    insideQuote = quoted !== null;
  }
  return body;
}

/** Recognises a Claude Code selection menu (permission, question, trust dialog) at the bottom of a pane. */
export function parseTuiPrompt(screen: string[]): TuiPrompt | null {
  const footerIndex = findMenuEnd(screen);
  if (footerIndex < 0) {
    return null;
  }
  const screenWidth = Math.max(...screen.map((line) => line.length));
  const previewSplit = splitPreviewColumn(screen, footerIndex);
  const lines = previewSplit?.lines ?? screen;
  const block = readNumberedOptions(lines, footerIndex, screenWidth, previewSplit !== null) ?? readCursorOptions(lines, footerIndex);
  if (!block) {
    return null;
  }

  const options = block.options.map((option, index) => ({
    ...option,
    freeText: !option.confirmsSelection && (FREE_TEXT_PLACEHOLDER.test(option.label) || index === block.freeTextSlotIndex),
  }));

  const dialogText = readBody(lines, block.topIndex);
  const body = dialogText.filter((line) => !QUESTION_SET_TABS.test(line));
  const safeguardPause = body.some((line) => SAFEGUARD_TITLE.test(line));
  const question = safeguardPause
    ? 'Session paused'
    : [...body].reverse().find((line) => line.endsWith('?')) ?? body.join(' ');
  const questionTabs = body.length < dialogText.length || body.some((line) => REVIEW_TITLE.test(line));
  return {
    question, body, options, questionTabs, safeguardPause, preview: previewSplit?.preview ?? [], unreadable: false,
  };
}

const TRUST_DIALOG_TITLE = 'Accessing workspace:';
const TRUST_FOLDER_OPTION = 'Yes, I trust this folder';

/** Index of "Yes, I trust this folder" when the prompt is Claude's folder-trust dialog, else -1. */
export function trustFolderOptionIndex(prompt: TuiPrompt | null): number {
  if (!prompt?.body.includes(TRUST_DIALOG_TITLE)) {
    return -1;
  }
  return prompt.options.findIndex((option) => option.label === TRUST_FOLDER_OPTION);
}

const UNREADABLE_SCREEN_LINES = 30;

/**
 * Stands in for a dialog Claude waits on but `parseTuiPrompt` cannot read (a
 * layout it does not know yet): the bottom of the screen, from the dialog's top
 * rule when one is visible, so the user can still answer it with raw keys.
 */
export function unreadablePrompt(screen: string[]): TuiPrompt {
  const last = lastNonEmptyIndex(screen);
  let top = Math.max(0, last - UNREADABLE_SCREEN_LINES + 1);
  for (let index = last - 1; index >= top; index -= 1) {
    if (DIALOG_BORDER.test(screen[index])) {
      top = index + 1;
      break;
    }
  }
  const body = screen.slice(top, last + 1).map((line) => line.trimEnd());
  return { question: '', body, options: [], questionTabs: false, safeguardPause: false, preview: [], unreadable: true };
}

/** Which way to switch an AskUserQuestion set's tabs. */
export type QuestionStep = 'previous' | 'next';

/** The free-text slot still shows its placeholder: nothing has been typed into it. */
export function isEmptyFreeTextSlot(option: TuiPromptOption): boolean {
  return option.freeText && FREE_TEXT_PLACEHOLDER.test(option.label);
}

/** tmux key names that move the menu cursor from the selected option to `targetIndex`, without confirming. */
export function keysToReachOption(prompt: TuiPrompt, targetIndex: number): string[] {
  const selectedIndex = Math.max(0, prompt.options.findIndex((option) => option.selected));
  const distance = targetIndex - selectedIndex;
  return Array.from({ length: Math.abs(distance) }, () => (distance > 0 ? 'Down' : 'Up'));
}

/** tmux key names that move the menu cursor from the selected option to `targetIndex` and confirm. */
export function keysForOption(prompt: TuiPrompt, targetIndex: number): string[] {
  return [...keysToReachOption(prompt, targetIndex), 'Enter'];
}

const INPUT_PROMPT = /^[>❯]\s?/;
const PASTING = /^\s*Pasting…/;
/** A named session's name is drawn into the box's top rule: `──── Fix the login ─`. */
const INPUT_BOX_TOP_RULE = /^\s*─{10,}(?: .+ ─+)?\s*$/;

/** True when `lines[index]` is the input box's prompt line, right under its top rule. */
export function isInputPromptLine(lines: string[], index: number): boolean {
  return index >= 1 && INPUT_PROMPT.test(lines[index]) && INPUT_BOX_TOP_RULE.test(lines[index - 1]);
}

/**
 * Claude Code reads Enter right after a backslash as "insert a new line" (in the
 * prompt box and in a free-text answer slot alike), so text pasted with a trailing
 * `\` would stay unsent. A space after it keeps the backslash literal; Claude trims
 * that space from a prompt.
 */
export function withLiteralTrailingBackslash(text: string): string {
  return text.endsWith('\\') ? `${text} ` : text;
}

export type InputBox = {
  text: string;
  /** The TUI is still absorbing a paste: the box looks empty but the text is about to appear. */
  pasting: boolean;
};

/** The prompt input box (`> ` between two horizontal rules) when it is on screen and no menu covers it. */
export function readInputBox(lines: string[]): InputBox | null {
  if (findMenuEnd(lines) >= 0) {
    return null;
  }
  for (let index = lines.length - 1; index >= 1; index -= 1) {
    if (!isInputPromptLine(lines, index)) {
      continue;
    }
    const closingRule = lines.findIndex((line, lineIndex) => lineIndex > index && DIALOG_BORDER.test(line));
    if (closingRule < 0) {
      return null;
    }
    const text = [lines[index].replace(INPUT_PROMPT, ''), ...lines.slice(index + 1, closingRule)]
      .map((line) => line.trim())
      .join('\n')
      .trim();
    return { text, pasting: lines.slice(closingRule + 1).some((line) => PASTING.test(line)) };
  }
  return null;
}

export function isInputReady(lines: string[]): boolean {
  return readInputBox(lines) !== null;
}
