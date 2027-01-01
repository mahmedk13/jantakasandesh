// WordPress.com REST API helper for GitHub Actions.
'use strict';

const SITE = (process.env.WP_SITE_URL || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
const required = ['WP_SITE_URL', 'WP_USERNAME', 'WP_APP_PASSWORD', 'WP_CLIENT_ID', 'WP_CLIENT_SECRET'];
// Site-wide fallback image: Voice of Kranti default news thumbnail (1200x675).
const DEFAULT_FEATURED_IMAGE_ID = Number(process.env.WP_DEFAULT_FEATURED_IMAGE_ID || 2068);
const DEFAULT_FEATURED_IMAGE_URL = process.env.WP_DEFAULT_FEATURED_IMAGE_URL || 'https://voiceofkranti.com/wp-content/uploads/2027/01/voice-of-kranti-default-news-photo.jpg';

function validateConfig() {
  const missing = required.filter((key) => !process.env[key]);
  if (missing.length) throw new Error('Missing WordPress configuration: ' + missing.join(', '));
  if (!SITE) throw new Error('WP_SITE_URL is invalid.');
}

async function getAccessToken() {
  validateConfig();
  const body = new URLSearchParams({
    client_id: process.env.WP_CLIENT_ID,
    client_secret: process.env.WP_CLIENT_SECRET,
    grant_type: 'password',
    username: process.env.WP_USERNAME,
    password: process.env.WP_APP_PASSWORD,
  });
  const response = await fetch('https://public-api.wordpress.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(30000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    throw new Error('WordPress OAuth failed (HTTP ' + response.status + '): ' +
      (data.error_description || data.error || 'No access token returned'));
  }
  return data.access_token;
}

async function findPostBySlug(token, slug) {
  const url = 'https://public-api.wordpress.com/rest/v1.1/sites/' +
    encodeURIComponent(SITE) + '/posts/slug:' + encodeURIComponent(slug);
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(20000),
  });
  if (response.status === 404) return null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    throw new Error('WordPress slug lookup failed (HTTP ' + response.status + '): ' +
      (data.message || data.error || 'Unknown API error'));
  }
  return data;
}

async function verifyPublicOgImage(postUrl, expectedImageUrl) {
  if (!postUrl || !expectedImageUrl) throw new Error('Cannot verify social image: post URL or image URL is missing.');
  const expected = new URL(expectedImageUrl);
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(postUrl, {
        headers: {
          'User-Agent': 'WhatsApp/2.0 (compatible; VoiceOfKrantiPreviewCheck/1.0)',
          Accept: 'text/html',
        },
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) throw new Error('Public article returned HTTP ' + response.status + '.');
      const html = await response.text();
      const tags = html.match(/<meta\b[^>]*>/gi) || [];
      let image = '';
      for (const tag of tags) {
        if (!/\bproperty\s*=\s*["']og:image["']/i.test(tag)) continue;
        const match = tag.match(/\bcontent\s*=\s*["']([^"']+)["']/i);
        if (match) { image = match[1]; break; }
      }
      if (!image) throw new Error('Public article has no og:image tag.');
      const actual = new URL(image, postUrl);
      const expectedFile = expected.pathname.split('/').pop().toLowerCase();
      const actualFile = actual.pathname.split('/').pop().toLowerCase();
      if (!expectedFile || actualFile !== expectedFile) {
        throw new Error('Public og:image does not match the uploaded WordPress media file.');
      }
      return image;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 2500 * attempt));
    }
  }
  throw new Error('Social preview image verification failed: ' + (lastError?.message || 'unknown error'));
}

async function createPost(token, post) {
  if (!post || !post.title) throw new Error('A post title is required.');
  const body = new URLSearchParams();
  body.set('title', String(post.title));
  body.set('content', String(post.content || ''));
  body.set('status', post.status || 'draft');
  if (post.excerpt) body.set('excerpt', String(post.excerpt));
  if (post.slug) body.set('slug', String(post.slug));
  if (Array.isArray(post.categories) && post.categories.length) {
    body.set('categories', post.categories.join(','));
  }
  if (Array.isArray(post.tags) && post.tags.length) {
    body.set('tags', post.tags.join(','));
  }
  if (post.date) body.set('date', new Date(post.date).toISOString());

  // Every published story must have a WordPress-hosted featured image so
  // Facebook/WhatsApp crawlers always receive a stable og:image. Use the
  // article's uploaded media ID when available; otherwise use the site default.
  const suppliedImageId = Number(post.featured_image);
  const featuredImageId = Number.isInteger(suppliedImageId) && suppliedImageId > 0
    ? suppliedImageId
    : DEFAULT_FEATURED_IMAGE_ID;
  const expectedMediaUrl = post.featured_image_url ||
    (featuredImageId === DEFAULT_FEATURED_IMAGE_ID ? DEFAULT_FEATURED_IMAGE_URL : '');
  body.set('featured_image', String(featuredImageId));
  // Tell Jetpack Social to use this post's featured image for link previews.
  body.set('meta[jetpack_social_options][media_source]', 'featured-image');
  body.set('meta[jetpack_social_options][version]', '2');
  body.set('meta[jetpack_publicize_feature_enabled]', 'true');

  const response = await fetch('https://public-api.wordpress.com/rest/v1.1/sites/' +
    encodeURIComponent(SITE) + '/posts/new', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: AbortSignal.timeout(30000),
    });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    throw new Error('WordPress post create failed (HTTP ' + response.status + '): ' +
      (data.message || data.error || 'Unknown API error'));
  }
  const publicUrl = data.URL || data.url || '';
  const responseImage = typeof data.featured_image === 'string'
    ? data.featured_image
    : (data.featured_image?.URL || data.featured_image?.url || '');
  const imageUrlToVerify = expectedMediaUrl || responseImage;
  if (!publicUrl) throw new Error('WordPress did not return the public URL needed to verify the social preview image.');
  if (!imageUrlToVerify) throw new Error('Expected featured-image URL is missing; cannot verify the social preview image.');

  // The v1.1 create endpoint can silently ignore nested Jetpack meta fields.
  // Persist them with the WP REST v2 post update endpoint, then read them back
  // before declaring the post ready for social sharing.
  const postId = Number(data.ID || data.id);
  if (!Number.isInteger(postId) || postId <= 0) {
    throw new Error('WordPress did not return a valid post ID; cannot save social preview settings.');
  }
  const socialOptions = {
    media_source: 'featured-image',
    version: 2,
    image_generator_settings: {
      template: 'highway',
      default_image_id: 0,
      font: '',
      enabled: false,
    },
  };
  const settingsResponse = await fetch(
    'https://public-api.wordpress.com/wp/v2/sites/' + encodeURIComponent(SITE) + '/posts/' + postId,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        featured_media: featuredImageId,
        meta: {
          jetpack_social_options: socialOptions,
          jetpack_publicize_feature_enabled: true,
        },
      }),
      signal: AbortSignal.timeout(30000),
    }
  );
  const settingsData = await settingsResponse.json().catch(() => ({}));
  if (!settingsResponse.ok || settingsData.code || settingsData.error) {
    throw new Error('WordPress post created, but saving WhatsApp/social preview settings failed (HTTP ' +
      settingsResponse.status + '): ' + (settingsData.message || settingsData.error || settingsData.code || 'Unknown API error'));
  }
  const savedSocialOptions = settingsData.meta?.jetpack_social_options;
  if (!savedSocialOptions || savedSocialOptions.media_source !== 'featured-image') {
    throw new Error('WordPress did not confirm the featured-image social preview setting after save.');
  }

  await verifyPublicOgImage(publicUrl, imageUrlToVerify);
  return data;
}


async function uploadMedia(token, sourceUrl, filename) {
  const source = await fetch(sourceUrl, { signal: AbortSignal.timeout(45000) });
  if (!source.ok) throw new Error('Image download failed (HTTP ' + source.status + ').');
  const contentType = source.headers.get('content-type') || 'image/jpeg';
  if (!contentType.startsWith('image/')) throw new Error('Source URL did not return an image.');
  const bytes = await source.arrayBuffer();
  if (!bytes.byteLength) throw new Error('Downloaded image is empty.');
  const form = new FormData();
  form.append('media[]', new Blob([bytes], { type: contentType }), filename || 'vok-image.jpg');
  const response = await fetch('https://public-api.wordpress.com/rest/v1.1/sites/' +
    encodeURIComponent(SITE) + '/media/new', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      body: form,
      signal: AbortSignal.timeout(60000),
    });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    throw new Error('WordPress media upload failed (HTTP ' + response.status + '): ' +
      (data.message || data.error || 'Unknown API error'));
  }
  const media = Array.isArray(data.media) ? data.media[0] : data;
  if (!media || !media.URL) throw new Error('WordPress media upload returned no media URL.');
  return media;
}


async function uploadMediaBuffer(token, bytes, filename, contentType = 'image/jpeg') {
  if (!bytes || !bytes.byteLength) throw new Error('Image buffer is empty.');
  const form = new FormData();
  form.append('media[]', new Blob([bytes], { type: contentType }), filename || 'vok-image.jpg');
  const response = await fetch('https://public-api.wordpress.com/rest/v1.1/sites/' +
    encodeURIComponent(SITE) + '/media/new', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      body: form,
      signal: AbortSignal.timeout(60000),
    });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    throw new Error('WordPress media upload failed (HTTP ' + response.status + '): ' +
      (data.message || data.error || 'Unknown API error'));
  }
  const media = Array.isArray(data.media) ? data.media[0] : data;
  if (!media || !media.URL || !media.ID) throw new Error('WordPress media upload returned no media ID or URL.');
  return media;
}

module.exports = { getAccessToken, findPostBySlug, createPost, uploadMedia, uploadMediaBuffer, verifyPublicOgImage };
