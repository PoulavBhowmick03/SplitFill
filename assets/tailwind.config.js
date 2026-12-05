/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        background: "#0B0C0F",
        surface: "#0B0C0F",
        "surface-low": "#13151B",
        "surface-container": "#1B1E27",
        "surface-high": "#232734",
        "on-surface": "#F4F4F5",
        "on-surface-muted": "#9CA3AF",
        "on-surface-subtle": "#8B92A0",
        "cta-bg": "#F8FAFC",
        "cta-ink": "#0B0C0F",
        accent: "#12D890",
        "on-accent": "#042419",
        amber: "#F59E0B",
        "outline-subtle": "#202430",
        outline: "#262A36",
        "outline-strong": "#3B4254",
        error: "#FF5449",
      },
      fontFamily: {
        sans: ['"Geist"', "sans-serif"],
        mono: ['"Geist Mono"', "monospace"],
      },
      borderRadius: {
        sm: "4px",
        DEFAULT: "6px",
        md: "8px",
        lg: "12px",
        full: "9999px",
      },
    },
  },
};
