#!/usr/bin/env node
'use strict';
require('dotenv').config();
const mongoose = require('mongoose');
const path = require('node:path');
const { News, generateSlug } = require('./models/News');
const { getAccessToken, findPostBySlug, createPost, uploadMedia } = require('./lib/wordpress');

const CATEGORY_IDS = {
  desh: 1362, videsh: 1363, rajniti: 1364, crime: 1365,
  itihas: 1366, vyapar: 1367, khel: 1368, manoranjan: 1369,
  bhopal: 1360, indore: 1361, rajya: 1359,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function contentToHtml(value) {
  return String(value || '').split(/\n{2,}/).map(part => {
    const block = part.trim();
    if (!block) return '';
    if (/^##\s+/.test(block)) return '<h2>' + escapeHtml(block.replace(/^##\s+/, '')) + '</h2>';
    if (/^###\s+/.test(block)) return '<h3>' + escapeHtml(block.replace(/^###\s+/, '')) + '</h3>';
    return '<p>' + escapeHtml(block).replace(/\n/g, '<br>') + '</p>';
  }).filter(Boolean).join('\n');
}

function safeFilename(url, index) {
  try {
    const name = path.basename(new URL(url).pathname);
    return name && /\.[a-z0-9]{2,5}$/i.test(name) ? name : 'vok-image-' + (index + 1) + '.jpg';
  } catch {
    return 'vok-image-' + (index + 1) + '.jpg';
  }
}

async function migrateArticle(token, article, stats) {
  const slug = String(article.slug || generateSlug(article.heading) || article._id);
  const existing = await findPostBySlug(token, slug);
  if (existing) {
    stats.skipped++;
    console.log('SKIP_DUPLICATE', JSON.stringify({ mongoId: String(article._id), wordpressId: existing.ID, slug }));
    return;
  }

  const photos = [...new Set((Array.isArray(article.photos) ? article.photos : []).filter(Boolean))];
  const uploaded = [];
  let articleImageFailures = 0;
  for (let i = 0; i < photos.length; i++) {
    try {
      const media = await uploadMedia(token, photos[i], safeFilename(photos[i], i));
      uploaded.push(media);
    } catch (error) {
      stats.imageFailures++;
      articleImageFailures++;
      console.error('IMAGE_UPLOAD_FAILED', JSON.stringify({
        mongoId: String(article._id), imageIndex: i + 1, sourceHost: (() => {
          try { return new URL(photos[i]).hostname; } catch { return 'invalid-url'; }
        })(), message: error.message,
      }));
      // An unavailable source image must not block publication of valid article text.
      // Continue attempting the remaining images and publish with the images that succeeded.
    }
  }

  let html = contentToHtml(article.content);
  if (uploaded.length) {
    const figures = uploaded.map((media, i) =>
      '<figure><img src="' + escapeHtml(media.URL) + '" alt="' + escapeHtml(article.heading) +
      '" loading="lazy">' + (i === 0 ? '<figcaption>' + escapeHtml(article.heading) + '</figcaption>' : '') +
      '</figure>').join('\n');
    html = figures + '\n' + html;
  }
  if (article.rssLink) {
    html += '\n<p><small>मूल स्रोत: <a href="' + escapeHtml(article.rssLink) +
      '" rel="nofollow noopener">स्रोत लिंक</a></small></p>';
  }

  const categoryKey = article.category === 'rajya'
    ? (article.state === 'bhopal' ? 'bhopal' : article.state === 'indore' ? 'indore' : 'rajya')
    : article.category;
  const categoryId = CATEGORY_IDS[categoryKey] || CATEGORY_IDS.desh;
  const post = await createPost(token, {
    title: article.heading,
    content: html,
    slug,
    date: article.date || article.createdAt || new Date(),
    categories: [categoryId],
    status: 'publish',
    excerpt: String(article.content || '').replace(/[#*_\\n]/g, ' ').slice(0, 250),
    featured_image: uploaded[0] ? uploaded[0].ID : undefined,
    featured_image_url: uploaded[0] ? uploaded[0].URL : undefined,
  });
  stats.published++;
  stats.imagesUploaded += uploaded.length;
  if (articleImageFailures > 0) stats.publishedWithImageErrors++;
  console.log('PUBLISHED', JSON.stringify({
    mongoId: String(article._id), wordpressId: post.ID, status: post.status,
    title: article.heading, url: post.URL, imagesUploaded: uploaded.length,
    imageFailures: articleImageFailures, categoryId,
  }));
}

async function main() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is missing.');
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
  try {
    const token = await getAccessToken();
    const query = {
      brand: 'vok',
      $or: [{ isImportant: true }, { isPermanent: true }],
      heading: { $exists: true, $ne: '' },
      content: { $exists: true, $ne: '' },
    };
    const total = await News.countDocuments(query);
    console.log('ELIGIBLE_ARTICLES', total);
    const stats = { published: 0, publishedWithImageErrors: 0, skipped: 0, failed: 0, imagesUploaded: 0, imageFailures: 0 };
    const cursor = News.find(query).sort({ date: 1, _id: 1 }).lean().cursor();
    for await (const article of cursor) {
      try {
        await migrateArticle(token, article, stats);
      } catch (error) {
        stats.failed++;
        console.error('ARTICLE_FAILED', JSON.stringify({
          mongoId: String(article._id), heading: article.heading, message: error.message,
        }));
      }
    }
    console.log('MIGRATION_SUMMARY', JSON.stringify({ total, ...stats }));
    if (stats.failed > 0) process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(async error => {
  console.error('FATAL:', error.message);
  try { await mongoose.disconnect(); } catch {}
  process.exit(1);
});
