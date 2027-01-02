// Packaged in place of `sharp`: @xenova/transformers imports it at load for image models, and InboxPie only embeds
// text. Real sharp needs a native libvips per platform; this stub lets one build serve every Mac and Windows target.
module.exports = function sharp() {
  throw new Error("InboxPie does not process images");
};
