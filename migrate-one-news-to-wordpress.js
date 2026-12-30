#!/usr/bin/env node
'use strict';
require('dotenv').config();
const mongoose = require('mongoose');
const { News } = require('./models/News');
const { getAccessToken, findPostBySlug, createPost } = require('./lib/wordpress');

const CATEGORY_IDS = {
  desh: 1362, videsh: 1363, rajniti: 1364, crime: 1365,
  itihas: 1366, vyapar: 1367, khel: 1368, manoranjan: 1369,
  bhopal: 1360, indore: 1361, rajya: 1359,
};

function htmlEscape(value) {
  return String(value || '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function toWordPressHtml(markdown) {
  return String(markdown || '').split(/\n{2,}/).map(part => {
    const block = part.trim();
    if (!block) return '';
    if (block.startsWith('## ')) return '<h2>' + htmlEscape(block.slice(3)) + '</h2>';
    return '<p>' + htmlEscape(block).replace(/\n/g, '<br>') + '</p>';
  }).filter(Boolean).join('\n');
}

async function main() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is missing.');
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
  try {
    const article = await News.findOne({
      brand: 'vok',
      $or: [{ isImportant: true }, { isPermanent: true }],
      heading: { $exists: true, $ne: '' },
      content: { $exists: true, $ne: '' },
    }).sort({ isPermanent: -1, isImportant: -1, date: -1 }).lean();
    if (!article) throw new Error('No Voice of Kranti article flagged isImportant or isPermanent was found in MongoDB.');

    const token = await getAccessToken();
    const slug = article.slug || String(article._id);
    const existing = await findPostBySlug(token, slug);
    if (existing) {
      console.log('SKIP: WordPress already has this slug.');
      console.log(JSON.stringify({ id: existing.ID, status: existing.status, slug: existing.slug }));
      return;
    }

    let html = toWordPressHtml(article.content);
    const photos = Array.isArray(article.photos) ? article.photos.filter(Boolean) : [];
    if (photos.length) {
      const images = photos.map((url, index) =>
        '<figure><img src="' + htmlEscape(url) + '" alt="' + htmlEscape(article.heading) +
        '" loading="lazy">' + (index === 0 ? '' : '') + '</figure>').join('\n');
      html = images + '\n' + html;
    }
    if (article.rssLink) {
      html += '\n<p><small>मूल स्रोत: <a href="' + htmlEscape(article.rssLink) +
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
      date: article.date || new Date(),
      categories: [categoryId],
      status: 'publish',
      excerpt: String(article.content || '').replace(/[#*_\n]/g, ' ').slice(0, 250),
    });
    console.log('SUCCESS: One eligible MongoDB article published to WordPress.');
    console.log(JSON.stringify({
      mongoId: String(article._id), wordpressId: post.ID, status: post.status,
      title: post.title, url: post.URL, categoryId,
    }));
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(async error => {
  console.error('ERROR:', error.message);
  try { await mongoose.disconnect(); } catch {}
  process.exit(1);
});
