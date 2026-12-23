import { defineEnvVars } from '@sveltejs/kit/env';

export const variables = defineEnvVars({
	BLOG_CMS_DB: { schema: (input) => input },
	BLOG_CMS_DEPLOY_STATE_FILE: { schema: (input) => input },
	BLOG_CONTENT_BASE_DIR: { schema: (input) => input },
	BLOG_BUILD_COMMAND: { schema: (input) => input },
	R2_ACCOUNT_ID: { schema: (input) => input },
	R2_ACCESS_KEY_ID: { schema: (input) => input },
	R2_SECRET_ACCESS_KEY: { schema: (input) => input },
	R2_IMAGE_BUCKET: { schema: (input) => input },
	R2_MASTERS_BUCKET: { schema: (input) => input },
	R2_MASTERS_JURISDICTION: { schema: (input) => input },
	BLOG_IMAGE_BASE_URL: { schema: (input) => input }
});
