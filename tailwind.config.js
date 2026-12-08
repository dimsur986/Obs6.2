module.exports = {
  content: ['./index.html', './js/**/*.js'],
      darkMode: 'class',
      theme: {
        extend: {
          spacing: { '68': '17rem', '76': '19rem' },
          boxShadow: { xs: '0 1px 2px 0 rgb(0 0 0 / 0.05)' },
          backdropBlur: { xs: '2px' },
          fontFamily: {
            sans: ['Inter', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'Roboto', 'sans-serif'],
            mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
          },
          colors: {
            clinical: {
              50: '#f0fdfa',
              100: '#ccfbf1',
              500: '#14b8a6',
              600: '#0d9488',
              700: '#0f766e',
              900: '#134e4a',
            },
            ok: {
              bg: '#06090f',
              surface: '#0d131f',
              elevated: '#141d2e',
              border: '#1e293b',
            }
          }
        }
      }
    }
