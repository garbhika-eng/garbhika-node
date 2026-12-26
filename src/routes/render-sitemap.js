import mongoose from 'mongoose'
import { ContentItem } from '../content/models.js'

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }

// Published blog posts, glossary terms and help articles. The sitemap still works if this fails.
async function articlePaths() {
  if (mongoose.connection.readyState !== 1) return []
  try {
    const rows = await ContentItem.find({ status: 'published' }).select('type slug').limit(40000).lean()
    return rows.map(row => `/${row.type === 'kb' ? 'knowledge-base' : row.type}/${row.slug}/`)
  } catch {
    return []
  }
}

export async function renderSitemap(_req, res) {
  res.set('Cache-Control', 'no-store')
  try {
    const origin = new URL(process.env.SITEMAP_SITE_URL || 'https://garbhika.com').origin
    const response = await fetch(new URL('/sitemap-pages.json', origin), {
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    })
    if (!response.ok) throw new Error(`Page manifest returned HTTP ${response.status}`)

    const { paths } = await response.json()
    if (!Array.isArray(paths) || !paths.includes('/') || paths.length > 50000) {
      throw new Error('Invalid public-page manifest')
    }
    const entries = [...new Set([...paths, ...await articlePaths()])].map((path) => {
      if (typeof path !== 'string' || !/^\/(?:[a-z0-9][a-z0-9-]*\/)*$/.test(path)) {
        throw new Error('Invalid public page path')
      }
      const location = new URL(path, origin).href.replace(/[&<>"']/g, (character) => entities[character])
      return `  <url><loc>${location}</loc></url>`
    })
    return res.type('application/xml').send([
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      ...entries,
      '</urlset>',
      '',
    ].join('\n'))
  } catch {
    return res.status(503).type('text/plain').send('Sitemap temporarily unavailable')
  }
}
