export type UiTheme = "dark" | "light" | "warm-paper" | "slate-navy";

export const UI_THEME_STORAGE_KEY = "aurum_ui_theme";

export interface UiThemeMeta {
  id: UiTheme;
  label: string;
  desc: string;
  swatch: string;
}

export const UI_THEMES: UiThemeMeta[] = [
  { id: "dark", label: "Dark", desc: "Obsidian terminal default", swatch: "#090A0D" },
  { id: "light", label: "Light", desc: "Crisp daylight institutional", swatch: "#F6F7F9" },
  { id: "warm-paper", label: "Warm Paper", desc: "Editorial low-glare sepia", swatch: "#F4F1EA" },
  { id: "slate-navy", label: "Slate Navy", desc: "Deep marine night desk", swatch: "#0F1520" },
];

export interface ChartThemePalette {
  background: string;
  textColor: string;
  gridColor: string;
  borderColor: string;
  crosshairBg: string;
  upColor: string;
  downColor: string;
  warnColor: string;
  volumeColor: string;
  inkPrimary: string;
  entryLineColor: string;
  elevatedBg: string;
  bullBg: string;
  bearBg: string;
}

const CHART_PALETTES: Record<UiTheme, ChartThemePalette> = {
  dark: {
    background: "#090A0D",
    textColor: "#9BA3B4",
    gridColor: "#141820",
    borderColor: "#232834",
    crosshairBg: "#171A22",
    upColor: "#22C55E",
    downColor: "#F43F5E",
    warnColor: "#F59E0B",
    volumeColor: "#334155",
    inkPrimary: "#F3F4F6",
    entryLineColor: "rgba(243, 244, 246, 0.55)",
    elevatedBg: "#171A22",
    bullBg: "#0D2418",
    bearBg: "#261117",
  },
  light: {
    background: "#F6F7F9",
    textColor: "#4B5364",
    gridColor: "#ECEFF5",
    borderColor: "#DDE1EA",
    crosshairBg: "#FFFFFF",
    upColor: "#15803D",
    downColor: "#BE123C",
    warnColor: "#B45309",
    volumeColor: "#94A3B8",
    inkPrimary: "#111318",
    entryLineColor: "rgba(17, 19, 24, 0.45)",
    elevatedBg: "#F0F2F6",
    bullBg: "#ECFDF3",
    bearBg: "#FFF1F2",
  },
  "warm-paper": {
    background: "#F4F1EA",
    textColor: "#575148",
    gridColor: "#EAE5DB",
    borderColor: "#DDD7CB",
    crosshairBg: "#FCFBF8",
    upColor: "#166534",
    downColor: "#B42318",
    warnColor: "#A16207",
    volumeColor: "#A8A092",
    inkPrimary: "#1C1915",
    entryLineColor: "rgba(28, 25, 21, 0.45)",
    elevatedBg: "#EDE9E0",
    bullBg: "#EAF5EE",
    bearBg: "#FDECEC",
  },
  "slate-navy": {
    background: "#0F1520",
    textColor: "#94A3B8",
    gridColor: "#192334",
    borderColor: "#2A3850",
    crosshairBg: "#1C2638",
    upColor: "#34D399",
    downColor: "#FB7185",
    warnColor: "#FBBF24",
    volumeColor: "#475569",
    inkPrimary: "#F1F5F9",
    entryLineColor: "rgba(241, 245, 249, 0.55)",
    elevatedBg: "#1C2638",
    bullBg: "#0E2B24",
    bearBg: "#2F1520",
  },
};

export function isUiTheme(value: unknown): value is UiTheme {
  return (
    value === "dark" ||
    value === "light" ||
    value === "warm-paper" ||
    value === "slate-navy"
  );
}

export function getChartThemePalette(theme: UiTheme = "dark"): ChartThemePalette {
  return CHART_PALETTES[theme] ?? CHART_PALETTES.dark;
}
