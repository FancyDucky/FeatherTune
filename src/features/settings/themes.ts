/** Colour themes. The full palettes live in App.css under [data-theme]. */
export const THEMES = [
  { id: 'midnight', label: 'Midnight', bg: '#0c0f13', accent: '#b6f36b' },
  { id: 'ocean', label: 'Ocean', bg: '#081116', accent: '#67d9ee' },
  { id: 'plum', label: 'Plum', bg: '#120c16', accent: '#e1a1ff' },
  { id: 'forest', label: 'Forest', bg: '#0b110d', accent: '#86e0a2' },
  { id: 'sunset', label: 'Sunset', bg: '#140d0a', accent: '#ff9e5e' },
  { id: 'rose', label: 'Rose', bg: '#140b10', accent: '#ff8fb8' },
  { id: 'crimson', label: 'Crimson', bg: '#130a0b', accent: '#ff6b74' },
  { id: 'gold', label: 'Gold', bg: '#12100a', accent: '#f5c65a' },
  { id: 'arctic', label: 'Arctic', bg: '#0d1117', accent: '#9ecbff' },
  { id: 'synthwave', label: 'Synthwave', bg: '#0f0a1a', accent: '#ff5fd7' },
  { id: 'graphite', label: 'Graphite', bg: '#0b0b0c', accent: '#e6e6e6' },
  { id: 'coffee', label: 'Coffee', bg: '#110d0a', accent: '#d9a878' },
] as const

export const SETTINGS_SECTIONS = [
  { id: 'sound', label: 'Sound' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'discord', label: 'Discord' },
  { id: 'rooms', label: 'Listen together' },
  { id: 'youtube', label: 'YouTube & downloads' },
  { id: 'shortcuts', label: 'Shortcuts' },
  { id: 'about', label: 'About' },
] as const

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]['id']
