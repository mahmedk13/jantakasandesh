<?php
/**
 * Plugin Name: Voice of Kranti News Desk
 * Description: Editorial publishing controls and server-rendered Google Search/News metadata for Voice of Kranti.
 * Version: 0.1.0
 * Author: Voice of Kranti
 * Requires at least: 6.5
 * Requires PHP: 7.4
 * Text Domain: voice-of-kranti-news-desk
 */
defined('ABSPATH') || exit;

final class VOK_News_Desk {
    const VERSION = '0.1.0';
    const META = '_vok_news_';

    public static function boot() {
        add_action('add_meta_boxes', [__CLASS__, 'add_meta_box']);
        add_action('save_post_post', [__CLASS__, 'save_meta'], 10, 2);
        add_action('admin_menu', [__CLASS__, 'admin_menu']);
        add_action('admin_notices', [__CLASS__, 'publishing_notice']);
        add_action('wp_head', [__CLASS__, 'render_head_metadata'], 1);
        add_action('init', [__CLASS__, 'register_rest_meta']);
    }

    public static function admin_menu() {
        add_menu_page(
            'Voice of Kranti News Desk',
            'News Desk',
            'edit_posts',
            'vok-news-desk',
            [__CLASS__, 'render_dashboard'],
            'dashicons-edit-page',
            3
        );
    }

    public static function render_dashboard() {
        if (!current_user_can('edit_posts')) {
            wp_die(esc_html__('You do not have permission to access this page.', 'voice-of-kranti-news-desk'));
        }
        $new_post_url = admin_url('post-new.php?post_type=post');
        $posts_url = admin_url('edit.php?post_type=post');
        ?>
        <div class="wrap vok-news-desk">
            <h1>Voice of Kranti News Desk</h1>
            <p>समाचार लिखें, संपादकीय जानकारी जोड़ें और प्रकाशन से पहले SEO जाँचें।</p>
            <p>
                <a class="button button-primary button-hero" href="<?php echo esc_url($new_post_url); ?>">नया समाचार लिखें</a>
                <a class="button button-secondary button-hero" href="<?php echo esc_url($posts_url); ?>">सभी समाचार देखें</a>
            </p>
            <hr>
            <h2>प्रकाशन से पहले जाँच</h2>
            <ul>
                <li>स्पष्ट और तथ्यपरक शीर्षक तथा पूरा समाचार正文।</li>
                <li>विशिष्ट फीचर्ड इमेज और उसका उपयुक्त वैकल्पिक टेक्स्ट।</li>
                <li>लेखक, प्रकाशन तिथि और संशोधन तिथि सही हों।</li>
                <li>स्रोत का नाम और मूल लिंक, जहाँ लागू हो।</li>
                <li>डुप्लिकेट या भ्रामक structured data न हो।</li>
            </ul>
            <p><strong>ध्यान दें:</strong> यह डेस्क मौजूदा WordPress पोस्ट और URLs को नहीं बदलता। Google News में शामिल होना या रैंकिंग मिलना किसी प्लगइन द्वारा सुनिश्चित नहीं किया जा सकता।</p>
        </div>
        <?php
    }

    public static function add_meta_box() {
        add_meta_box(
            'vok_news_details',
            'Voice of Kranti — Editorial & Google News Details',
            [__CLASS__, 'render_meta_box'],
            'post',
            'normal',
            'high'
        );
    }

    private static function fields() {
        return [
            'seo_description' => ['SEO description', 'textarea'],
            'source_name' => ['मूल स्रोत / Source name', 'text'],
            'source_url' => ['मूल स्रोत URL', 'url'],
            'news_keywords' => ['News keywords (comma separated)', 'text'],
            'image_caption' => ['फीचर्ड इमेज कैप्शन', 'text'],
        ];
    }

    public static function render_meta_box($post) {
        wp_nonce_field('vok_news_meta_save', 'vok_news_meta_nonce');
        echo '<p>ये जानकारी लेख के HTML और structured data में सर्वर-साइड उपलब्ध कराई जाती है। खाली वैकल्पिक फ़ील्ड के लिए कोई मनगढ़ंत मान नहीं जोड़ा जाएगा।</p>';
        foreach (self::fields() as $key => $field) {
            $value = get_post_meta($post->ID, self::META . $key, true);
            echo '<p><label for="vok_' . esc_attr($key) . '"><strong>' . esc_html($field[0]) . '</strong></label><br>';
            if ($field[1] === 'textarea') {
                echo '<textarea class="widefat" rows="3" id="vok_' . esc_attr($key) . '" name="vok_' . esc_attr($key) . '">' . esc_textarea($value) . '</textarea>';
            } else {
                echo '<input class="widefat" type="' . esc_attr($field[1]) . '" id="vok_' . esc_attr($key) . '" name="vok_' . esc_attr($key) . '" value="' . esc_attr($value) . '">';
            }
            echo '</p>';
        }
        echo '<p><em>मूल स्रोत URL केवल तभी भरें जब लेख किसी बाहरी स्रोत पर आधारित हो। अपनी रिपोर्टिंग के लिए इसे खाली छोड़ें।</em></p>';
    }

    public static function save_meta($post_id, $post) {
        if (!isset($_POST['vok_news_meta_nonce']) || !wp_verify_nonce(sanitize_text_field(wp_unslash($_POST['vok_news_meta_nonce'])), 'vok_news_meta_save')) return;
        if (defined('DOING_AUTOSAVE') && DOING_AUTOSAVE) return;
        if (wp_is_post_revision($post_id) || !current_user_can('edit_post', $post_id)) return;

        foreach (self::fields() as $key => $field) {
            $input = 'vok_' . $key;
            if (!isset($_POST[$input])) continue;
            $raw = wp_unslash($_POST[$input]);
            if ($field[1] === 'url') {
                $value = esc_url_raw($raw);
            } elseif ($field[1] === 'textarea') {
                $value = sanitize_textarea_field($raw);
            } else {
                $value = sanitize_text_field($raw);
            }
            if ($value === '') delete_post_meta($post_id, self::META . $key);
            else update_post_meta($post_id, self::META . $key, $value);
        }
    }

    public static function register_rest_meta() {
        foreach (array_keys(self::fields()) as $key) {
            register_post_meta('post', self::META . $key, [
                'single' => true,
                'type' => 'string',
                'show_in_rest' => true,
                'auth_callback' => function() { return current_user_can('edit_posts'); },
            ]);
        }
    }

    public static function publishing_notice() {
        global $pagenow, $post;
        if (!in_array($pagenow, ['post.php', 'post-new.php'], true) || !$post || $post->post_type !== 'post' || !current_user_can('edit_posts')) return;
        if ($post->post_status !== 'publish') return;
        $issues = self::get_publish_issues($post);
        if (!$issues) return;
        echo '<div class="notice notice-warning"><p><strong>Google News / SEO जाँच:</strong> ' . esc_html(implode(' ', $issues)) . '</p></div>';
    }

    private static function get_publish_issues($post) {
        $issues = [];
        if (trim(wp_strip_all_tags($post->post_title)) === '') $issues[] = 'शीर्षक जोड़ें।';
        if (trim(wp_strip_all_tags($post->post_content)) === '') $issues[] = 'समाचार का पूरा टेक्स्ट जोड़ें।';
        if (!has_post_thumbnail($post->ID)) $issues[] = 'फीचर्ड इमेज जोड़ें।';
        if (!get_the_author_meta('display_name', (int) $post->post_author)) $issues[] = 'लेखक की जानकारी जाँचें।';
        return $issues;
    }

    public static function render_head_metadata() {
        if (!is_singular('post')) return;
        $post_id = get_queried_object_id();
        if (!$post_id) return;
        $title = get_the_title($post_id);
        $description = get_post_meta($post_id, self::META . 'seo_description', true);
        if (!$description) $description = get_the_excerpt($post_id);
        if (!$description) $description = wp_trim_words(wp_strip_all_tags(strip_shortcodes(get_post_field('post_content', $post_id))), 35, '…');
        $description = trim(preg_replace('/\s+/', ' ', wp_strip_all_tags($description)));
        $url = get_permalink($post_id);
        $author_id = (int) get_post_field('post_author', $post_id);
        $author_name = get_the_author_meta('display_name', $author_id);
        $image = get_the_post_thumbnail_url($post_id, 'full');
        $image_id = get_post_thumbnail_id($post_id);
        $image_alt = $image_id ? get_post_meta($image_id, '_wp_attachment_image_alt', true) : '';
        $published = get_post_time('c', true, $post_id);
        $modified = get_post_modified_time('c', true, $post_id);
        $publisher_logo_id = get_theme_mod('custom_logo');
        $publisher_logo = $publisher_logo_id ? wp_get_attachment_image_url($publisher_logo_id, 'full') : get_site_icon_url(512);
        $keywords = get_post_meta($post_id, self::META . 'news_keywords', true);
        $source_name = get_post_meta($post_id, self::META . 'source_name', true);
        $source_url = get_post_meta($post_id, self::META . 'source_url', true);

        echo "\n<meta name=\"description\" content=\"" . esc_attr($description) . "\">\n";
        echo '<meta property="og:type" content="article">' . "\n";
        echo '<meta property="og:title" content="' . esc_attr($title) . '">' . "\n";
        echo '<meta property="og:description" content="' . esc_attr($description) . '">' . "\n";
        echo '<meta property="og:url" content="' . esc_url($url) . '">' . "\n";
        if ($image) echo '<meta property="og:image" content="' . esc_url($image) . '">' . "\n";
        echo '<meta property="article:published_time" content="' . esc_attr($published) . '">' . "\n";
        echo '<meta property="article:modified_time" content="' . esc_attr($modified) . '">' . "\n";

        $schema = [
            '@context' => 'https://schema.org',
            '@type' => 'NewsArticle',
            'mainEntityOfPage' => ['@type' => 'WebPage', '@id' => $url],
            'headline' => wp_strip_all_tags($title),
            'datePublished' => $published,
            'dateModified' => $modified,
            'author' => ['@type' => 'Person', 'name' => $author_name, 'url' => get_author_posts_url($author_id)],
            'publisher' => ['@type' => 'Organization', 'name' => get_bloginfo('name')],
            'description' => $description,
            'articleBody' => wp_trim_words(wp_strip_all_tags(strip_shortcodes(get_post_field('post_content', $post_id))), 500, ''),
            'inLanguage' => get_bloginfo('language'),
        ];
        if ($image) $schema['image'] = [$image];
        if ($publisher_logo) $schema['publisher']['logo'] = ['@type' => 'ImageObject', 'url' => $publisher_logo];
        if ($keywords) $schema['keywords'] = $keywords;
        if ($source_name && $source_url) {
            $schema['isBasedOn'] = ['@type' => 'CreativeWork', 'name' => $source_name, 'url' => $source_url];
        }
        if ($image_alt) $schema['thumbnailUrl'] = $image;
        echo '<script type="application/ld+json">' . wp_json_encode($schema, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "</script>\n";
    }
}
VOK_News_Desk::boot();
