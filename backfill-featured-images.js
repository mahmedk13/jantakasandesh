#!/usr/bin/env node
'use strict';
require('dotenv').config();
const { getAccessToken } = require('./lib/wordpress');

const SITE = (process.env.WP_SITE_URL || '').trim().replace(/^https?:\/\//i, '').replace(/\/$/, '').split('/')[0];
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

async function saveSocialSettings(token, post) {
  const image = post.featured_image;
  const imageId = typeof image === 'object' ? Number(image.ID || image.id) : Number(image);
  if (!imageId) return 'no_featured_image';

  const response = await fetch(
    'https://public-api.wordpress.com/wp/v2/sites/' + encodeURIComponent(SITE) + '/posts/' + post.ID,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        featured_media: imageId,
        meta: {
          jetpack_social_options: {
            media_source: 'featured-image',
            version: 2,
            image_generator_settings: {
              template: 'highway',
              default_image_id: 0,
              font: '',
              enabled: false,
            },
          },
          jetpack_publicize_feature_enabled: true,
        },
      }),
      signal: AbortSignal.timeout(30000),
    }
  );
  const saved = await response.json().catch(() => ({}));
  if (!response.ok || saved.code || saved.error) {
    throw new Error('HTTP ' + response.status + ': ' +
      (saved.message || saved.error || saved.code || 'Unknown error'));
  }
  if (Number(saved.featured_media) !== imageId) {
    throw new Error('Featured image ID was not retained.');
  }
  if (saved.meta?.jetpack_social_options?.media_source !== 'featured-image') {
    throw new Error('WordPress did not confirm media_source=featured-image.');
  }
  return 'updated';
}

async function main() {
  if (!SITE) throw new Error('WP_SITE_URL is missing.');
  const token = await getAccessToken();
  let page = 1, scanned = 0, updated = 0, noImage = 0, failed = 0;
  while (true) {
    const data = await api(token, '/posts?' + new URLSearchParams({
      number: String(PAGE_SIZE), page: String(page), status: 'publish',
      fields: 'ID,URL,featured_image',
    }));
    const posts = Array.isArray(data.posts) ? data.posts : [];
    if (!posts.length) break;
    scanned += posts.length;
    for (let offset = 0; offset < posts.length; offset += CONCURRENCY) {
      const batch = posts.slice(offset, offset + CONCURRENCY);
      const results = await Promise.all(batch.map(async post => {
        try {
          const result = await saveSocialSettings(token, post);
          if (result === 'no_featured_image') {
            noImage++;
            console.log('NO_IMAGE', post.ID, post.URL || '');
            return;
          }
          updated++;
          console.log('UPDATED', post.ID, post.URL || '');
        } catch (error) {
          failed++;
          console.error('FAILED', post.ID, post.URL || '', error.message);
        }
      }));
    }
    console.log(JSON.stringify({ page, scanned, updated, noImage, failed }));
    page++;
  }
  console.log(JSON.stringify({ complete: true, scanned, updated, noImage, failed }));
  if (failed) process.exitCode = 1;
}
main().catch(error => { console.error(error); process.exit(1); });
