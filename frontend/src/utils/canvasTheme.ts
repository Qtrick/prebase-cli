export type CanvasThemeMode = 'dark' | 'light';

export interface CanvasThemeTokens {
  surfaceBg: string;
  cardBg: string;
  cardBorder: string;
  cardBorderHover: string;
  cardBorderSelected: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accentBrand: string;
  accentSky: string;
  accentTeal: string;
  accentAmber: string;
  accentRose: string;
  accentViolet: string;
  edgeImport: string;
  edgeExport: string;
  edgeDynamic: string;
  edgeTypeOnly: string;
  edgeMixed: string;
  areaEdgeDefault: string;
  fileEdgeDefault: string;
  fileEdgeMuted: string;
}

const DARK_CANVAS_TOKENS: CanvasThemeTokens = {
  surfaceBg: '#0d111a',
  cardBg: 'rgba(19, 25, 36, 0.92)',
  cardBorder: 'rgba(216, 226, 248, 0.12)',
  cardBorderHover: '#38bdf8',
  cardBorderSelected: '#7c8aff',
  textPrimary: '#eef1fa',
  textSecondary: '#a5afc4',
  textMuted: '#7c879c',
  accentBrand: '#7c8aff',
  accentSky: '#38bdf8',
  accentTeal: '#4fd1c5',
  accentAmber: '#f59e0b',
  accentRose: '#f472b6',
  accentViolet: '#a78bfa',
  edgeImport: '#38bdf8',
  edgeExport: '#a78bfa',
  edgeDynamic: '#fbbf24',
  edgeTypeOnly: '#93c5fd',
  edgeMixed: '#2dd4bf',
  areaEdgeDefault: 'rgba(148, 163, 184, 0.56)',
  fileEdgeDefault: 'rgba(148, 163, 184, 0.58)',
  fileEdgeMuted: 'rgba(148, 163, 184, 0.08)',
};

const LIGHT_CANVAS_TOKENS: CanvasThemeTokens = {
  surfaceBg: '#f1f4fa',
  cardBg: 'rgba(255, 255, 255, 0.96)',
  cardBorder: 'rgba(23, 34, 56, 0.12)',
  cardBorderHover: '#0284c7',
  cardBorderSelected: '#4554b1',
  textPrimary: '#172238',
  textSecondary: '#526078',
  textMuted: '#5e6b83',
  accentBrand: '#4554b1',
  accentSky: '#0284c7',
  accentTeal: '#0f766e',
  accentAmber: '#d97706',
  accentRose: '#db2777',
  accentViolet: '#7c3aed',
  edgeImport: '#0284c7',
  edgeExport: '#7c3aed',
  edgeDynamic: '#d97706',
  edgeTypeOnly: '#2563eb',
  edgeMixed: '#0f766e',
  areaEdgeDefault: 'rgba(71, 85, 105, 0.56)',
  fileEdgeDefault: 'rgba(71, 85, 105, 0.58)',
  fileEdgeMuted: 'rgba(100, 116, 139, 0.09)',
};

/**
 * Returns pre-resolved, cached canvas theme tokens without per-frame DOM reads.
 */
export function getCanvasThemeTokens(theme: CanvasThemeMode = 'dark'): CanvasThemeTokens {
  return theme === 'light' ? LIGHT_CANVAS_TOKENS : DARK_CANVAS_TOKENS;
}
