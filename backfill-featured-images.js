#!/usr/bin/env node
'use strict';
require('dotenv').config();
const { getAccessToken } = require('./lib/wordpress');

const SITE = (process.env.WP_SITE_URL || '').replace(/^https?:\\/\\//, '').replace(/\\/$/, '');
const DEFAULT_IMAGE_ID = Number(process.env.DEFAULT_NEWS_FEATURED_IMAGE_ID || 2068);
const PAGE_SIZE = 100;
const CONCURRENCY = 5;

async function api(token, path, options = {}) {
  const response = await fetch('https://public-api.wordpress.com/rest/v1.1/sites/' +
    encodeURIComponent(SITE) + path, {
      ...options,
      headers: {
        Authorization: 'Bearer ' + token,
        ...(options.body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...(options.headers || {}),
      },
      signal: AbortSignal.timeout(30000),
    });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    throw new Error('WordPress API ' + response.status + ': ' +
      (data.message || data.error || 'Unknown error'));
  }
  return data;
}

async function main() {
  if (!SITE || !DEFAULT_IMAGE_ID) throw new Error('WP_SITE_URL or default image ID is missing.');
  const token = await getAccessToken();
  let page = 1, scanned = 0, updated = 0, alreadyHadImage = 0, failed = 0;
  while (true) {
    const data = await api(token, '/posts?' + new URLSearchParams({
      number: String(PAGE_SIZE), page: String(page), status: 'publish',
      fields: 'ID,URL,featured_image',
    }));
    const posts = Array.isArray(data.posts) ? data.posts : [];
    if (!posts.length) break;
    scanned += posts.length;
    const missing = posts.filter(post => {
      const image = post.featured_image;
      return !image || image === false || image === '' ||
        (typeof image === 'object' && !Number(image.ID || image.id));
    });
    alreadyHadImage += posts.length - missing.length;
    for (let offset = 0; offset < missing.length; offset += CONCURRENCY) {
      const batch = missing.slice(offset, offset + CONCURRENCY);
      const results = await Promise.all(batch.map(async post => {
        try {
          const body = new URLSearchParams({ featured_image: String(DEFAULT_IMAGE_ID) });
          const saved = await api(token, '/posts/' + post.ID, { method: 'POST', body });
          const image = saved.featured_image;
          const imageId = typeof image === 'object' ? Number(image.ID || image.id) : Number(image);
          if (imageId !== DEFAULT_IMAGE_ID) throw new Error('WordPress did not confirm the expected featured image.');
          console.log('UPDATED', post.ID, post.URL || '', imageId);
          return true;
        } catch (error) {
          failed++;
          console.error('FAILED', post.ID, post.URL || '', error.message);
          return false;
        }
      }));
      updated += results.filter(Boolean).length;
    }
    console.log(JSON.stringify({ page, scanned, updated, alreadyHadImage, failed }));
    page++;
  }
  console.log(JSON.stringify({ complete: true, scanned, updated, alreadyHadImage, failed }));
  if (failed) process.exitCode = 1;
}
main().catch(error => { console.error(error); process.exit(1); });
