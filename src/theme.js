// How the windows look (Windows only: macOS and Linux show the system's own
// dialogs). By default they are close to the app that opened them, so they fit
// next to it; `facedown theme` picks one look for good.
//
// Only fixed looks and one accent color can be chosen. The text colors can't
// be changed, so no setting can hide what a window says.

import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './keystore.js';

// Back: the window. Inset: input and boxes. Line: quiet borders. Edge: borders
// that must be seen. Soft: secondary text. Main / OnMain: the main button.
export const THEMES = {
  claude: {
    dark: { Back: '#262624', Inset: '#1B1B19', Line: '#3E3D39', Edge: '#8A8880', Text: '#FAF9F5', Soft: '#B8B5AB', Accent: '#D97757', Main: '#FAF9F5', OnMain: '#1B1B19', Hover: '#34332F' },
    light: { Back: '#FAF9F5', Inset: '#FFFFFF', Line: '#DEDBD0', Edge: '#7D7B73', Text: '#1B1B19', Soft: '#5E5C55', Accent: '#C05F3C', Main: '#1B1B19', OnMain: '#FAF9F5', Hover: '#EFECE2' },
  },
  codex: {
    dark: { Back: '#212121', Inset: '#171717', Line: '#3A3A3A', Edge: '#8C8C8C', Text: '#FFFFFF', Soft: '#B4B4B4', Accent: '#5BA8FF', Main: '#FFFFFF', OnMain: '#0D0D0D', Hover: '#303030' },
    light: { Back: '#FFFFFF', Inset: '#F7F7F7', Line: '#E3E3E3', Edge: '#7A7A7A', Text: '#0D0D0D', Soft: '#5D5D5D', Accent: '#0B6BCB', Main: '#0D0D0D', OnMain: '#FFFFFF', Hover: '#F0F0F0' },
  },
  facedown: {
    dark: { Back: '#111A2B', Inset: '#0B1220', Line: '#2A3850', Edge: '#7C8AA0', Text: '#F8FAFC', Soft: '#A9B6C8', Accent: '#2DD4BF', Main: '#F8FAFC', OnMain: '#0B1220', Hover: '#1B2740' },
    light: { Back: '#F8FAFC', Inset: '#FFFFFF', Line: '#DCE3EB', Edge: '#6B7A8D', Text: '#0B1220', Soft: '#4B5A6D', Accent: '#0D857B', Main: '#0B1220', OnMain: '#F8FAFC', Hover: '#E8EEF4' },
  },
};

const settingsFile = () => path.join(homeDir(), 'settings.json');
const validAccent = (c) => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);

function readSettings() {
  try {
    const s = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch {
    return {};
  }
}

/** The saved choice: { name: 'auto' or a theme, accent: '#rrggbb' or null }. Anything invalid counts as not set. */
export function savedTheme() {
  const { theme, accent } = readSettings();
  return { name: typeof theme === 'string' && Object.hasOwn(THEMES, theme) ? theme : 'auto', accent: validAccent(accent) ? accent : null };
}

export function saveTheme(name, accent) {
  if (name !== 'auto' && !Object.hasOwn(THEMES, name)) {
    throw new Error(`unknown theme "${name}" (choose auto, ${Object.keys(THEMES).join(', ')})`);
  }
  if (accent !== undefined && !validAccent(accent)) throw new Error('--accent needs a color like "#D97757" (in quotes)');
  const settings = { ...readSettings(), theme: name, accent };
  fs.mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(settingsFile(), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
}

let client = '';
/** The MCP client's own name for itself, from its first message. */
export function setClient(name) {
  client = typeof name === 'string' ? name : '';
}

/** The look that fits the app we run in. Unknown apps get facedown's own. */
export function detectTheme(clientName = client, env = process.env) {
  if (/claude/i.test(clientName)) return 'claude';
  // Cursor and VS Code are plain gray too.
  if (/codex|openai|chatgpt|cursor|visual studio code|vscode|copilot/i.test(clientName)) return 'codex';
  if (clientName) return 'facedown';
  // No MCP client: an AI running the command line, or a terminal inside an editor.
  if (env.CLAUDECODE) return 'claude';
  if (Object.keys(env).some((k) => k.startsWith('CODEX_') && k !== 'CODEX_HOME') || env.TERM_PROGRAM === 'vscode') return 'codex';
  return 'facedown';
}

/** The colors for the next window: { dark, light }. */
export function windowColors() {
  const { name, accent } = savedTheme();
  const { dark, light } = THEMES[name === 'auto' ? detectTheme() : name];
  const extra = accent ? { Accent: accent } : {};
  return { dark: { ...dark, ...extra }, light: { ...light, ...extra } };
}
