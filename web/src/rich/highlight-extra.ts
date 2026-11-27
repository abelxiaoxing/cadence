import type { LanguageFn } from "highlight.js";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import graphql from "highlight.js/lib/languages/graphql";
import java from "highlight.js/lib/languages/java";
import kotlin from "highlight.js/lib/languages/kotlin";
import less from "highlight.js/lib/languages/less";
import lua from "highlight.js/lib/languages/lua";
import perl from "highlight.js/lib/languages/perl";
import php from "highlight.js/lib/languages/php";
import r from "highlight.js/lib/languages/r";
import ruby from "highlight.js/lib/languages/ruby";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";

/** Secondary highlight.js grammars loaded on demand when a code block asks
 * for them, keeping initial Markdown downloads focused on core languages. */
export const extraLanguages: Readonly<Record<string, LanguageFn>> = {
  c,
  cpp,
  csharp,
  graphql,
  java,
  kotlin,
  less,
  lua,
  perl,
  php,
  r,
  ruby,
  scss,
  sql,
  swift,
};
