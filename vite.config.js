import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import { optimizeImageFile } from './scripts/pipeline/optimizeImage.mjs';
import { optimizeVideoFile } from './scripts/pipeline/optimizeVideo.mjs';

const NATIVE_FILE = /^m-[0-9a-f]{24}\.(webp|avif|mp4)$/;

const PROD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

const DEV_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'self' blob: ws: wss:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

/**
 * Injects strict browser-enforced Content-Security-Policy meta tag
 * (GitHub Pages ignores Netlify/Cloudflare _headers files).
 */
function injectSecurityMeta() {
  return {
    name: 'inject-security-meta',
    transformIndexHtml(html, ctx) {
      const csp = ctx.server ? DEV_CSP : PROD_CSP;
      const metaTag = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
      if (html.includes('<!-- SECURITY_CSP_META -->')) {
        return html.replace('<!-- SECURITY_CSP_META -->', metaTag);
      }
      return html.replace('</head>', `    ${metaTag}\n</head>`);
    },
  };
}

function walkFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

// Derive smaller renditions only from already-published assets. The encrypted
// manifest remains the only place mapping the opaque names to scenes.
async function buildCompactMedia(mediaDir) {
  if (!fs.existsSync(mediaDir)) return;
  const compactDir = path.join(mediaDir, 'compact');
  fs.mkdirSync(compactDir, { recursive: true });
  for (const file of fs.readdirSync(mediaDir, { withFileTypes: true })) {
    if (!file.isFile() || !NATIVE_FILE.test(file.name)) continue;
    const src = path.join(mediaDir, file.name);
    const dest = path.join(compactDir, file.name);
    const format = path.extname(file.name).slice(1);
    const { buffer, rawBytes } = format === 'mp4'
      ? await optimizeVideoFile(src, { compact: true, generatePoster: false })
      : await optimizeImageFile(src, { maxDimension: 576, targetMaxBytes: 18 * 1024, format });
    if (buffer.byteLength < rawBytes) fs.writeFileSync(dest, buffer);
    else fs.copyFileSync(src, dest);
  }
}

/**
 * Guarantees critical root static assets (CNAME, favicon.ico, pi-backup/)
 * are always copied into dist/ and verifies production build hygiene.
 */
function preserveStaticSiteAssets() {
  const rootDir = process.cwd();
  const distDir = path.resolve(rootDir, 'dist');
  const piBackupAllowedFiles = new Set(['index.html', 'privacy.html']);

  return {
    name: 'preserve-static-site-assets',
    configureServer(server) {
      // Never serve gitignored private-assets/ during local dev (including /@fs/ bypasses)
      server.middlewares.use((req, res, next) => {
        const rawPath = (req.url || '/').split('?')[0];
        let decodedPath = rawPath;
        try {
          decodedPath = decodeURIComponent(rawPath);
        } catch {
          res.statusCode = 400;
          res.end('Bad Request');
          return;
        }
        if (/(^|\/)private-assets(\/|$)/i.test(decodedPath) || /(^|\/)private-assets(\/|$)/i.test(rawPath)) {
          res.statusCode = 404;
          res.end('Not Found');
          return;
        }
        next();
      });

      server.middlewares.use('/pi-backup', (req, res, next) => {
        const rawPath = (req.url || '/').split('?')[0];
        let decodedPath = rawPath;
        try {
          decodedPath = decodeURIComponent(rawPath);
        } catch {
          res.statusCode = 400;
          res.end('Bad Request');
          return;
        }
        const relative = decodedPath === '/' || decodedPath === '' ? 'index.html' : decodedPath.replace(/^\/+/, '');
        if (!piBackupAllowedFiles.has(relative)) {
          res.statusCode = 404;
          res.end('Not Found');
          return;
        }
        const allowedBase = fs.realpathSync(path.resolve(rootDir, 'pi-backup'));
        const candidatePath = path.resolve(allowedBase, relative);
        if (!fs.existsSync(candidatePath)) {
          res.statusCode = 404;
          res.end('Not Found');
          return;
        }
        const realTarget = fs.realpathSync(candidatePath);
        if (!realTarget.startsWith(allowedBase + path.sep) || fs.statSync(realTarget).isDirectory()) {
          res.statusCode = 404;
          res.end('Not Found');
          return;
        }
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        fs.createReadStream(realTarget).pipe(res);
      });
    },
    async writeBundle() {
      await buildCompactMedia(path.join(distDir, 'm'));
    },
    closeBundle() {
      const filesToCopy = ['CNAME', 'favicon.ico'];
      for (const file of filesToCopy) {
        const src = path.resolve(rootDir, file);
        const dest = path.resolve(distDir, file);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, dest);
        }
      }

      const piBackupSrc = path.resolve(rootDir, 'pi-backup');
      const piBackupDest = path.resolve(distDir, 'pi-backup');
      if (fs.existsSync(piBackupSrc)) {
        fs.cpSync(piBackupSrc, piBackupDest, { recursive: true, force: true });
      }

      const requiredOutputs = [
        path.resolve(distDir, 'CNAME'),
        path.resolve(distDir, 'robots.txt'),
        path.resolve(distDir, 'pi-backup', 'index.html'),
        path.resolve(distDir, 'pi-backup', 'privacy.html'),
      ];
      for (const requiredPath of requiredOutputs) {
        if (!fs.existsSync(requiredPath)) {
          throw new Error(`Build verification failed: missing required static asset ${requiredPath}`);
        }
      }

      // Build privacy & hygiene check:
      // - Never ship source maps, third-party photo URLs, or human-named/raw media in dist/.
      // - Only opaque native filenames and their matching compact renditions are allowed.
      const builtFiles = walkFiles(distDir);
      const forbiddenExts = new Set(['.map', '.mp4', '.mov', '.jpg', '.jpeg', '.png', '.webp', '.avif', '.heic']);
      for (const filePath of builtFiles) {
        const rel = path.relative(distDir, filePath).split(path.sep).join('/');
        if (rel.startsWith('pi-backup/')) continue;

        const ext = path.extname(filePath).toLowerCase();
        if (forbiddenExts.has(ext)) {
          const name = path.basename(filePath);
          const original = `m/${name}`;
          const compact = rel === `m/compact/${name}` && fs.existsSync(path.join(distDir, original));
          if (!NATIVE_FILE.test(name) || (rel !== original && !compact)) {
            throw new Error(`Build privacy check failed: forbidden artifact in dist/: ${rel}`);
          }
        }

        if (ext === '.js' || ext === '.html' || ext === '.css') {
          const content = fs.readFileSync(filePath, 'utf8');
          if (content.includes('lh3.googleusercontent.com') || content.includes('fonts.googleapis.com')) {
            throw new Error(`Build privacy check failed: external third-party URL leaked in dist/${rel}`);
          }
          if (content.includes('story-data.js') || content.includes('private-assets')) {
            throw new Error(`Build privacy check failed: private/legacy asset reference leaked in dist/${rel}`);
          }
          if (/\/m\/(?:compact\/)?m-[0-9a-f]{24}\.(webp|avif|mp4)/i.test(content)) {
            throw new Error(`Build privacy check failed: opaque media URL leaked in plaintext dist/${rel}`);
          }
        }
      }

      const builtHtml = fs.readFileSync(path.resolve(distDir, 'index.html'), 'utf8');
      if (!builtHtml.includes('Content-Security-Policy') || !builtHtml.includes('noindex, nofollow')) {
        throw new Error('Build privacy check failed: dist/index.html missing CSP or noindex meta tags.');
      }
    },
  };
}

export default defineConfig({
  base: '/',
  publicDir: 'public',
  plugins: [injectSecurityMeta(), preserveStaticSiteAssets()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          three: ['three'],
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    fs: {
      deny: ['.env', '.env.*', '*.{crt,pem}', 'private-assets', 'private-assets/**'],
    },
  },
});
