/**
 * Whether a provider or a gateway that answered with a 5xx puts the fault on
 * the request itself. The same request would meet the same answer again, so
 * that is no outage. `said` are its words and any names given to the error.
 *
 * A name for the error decides wherever one is given. Words are weaker: a
 * gateway describes its upstream's failure with the words a provider uses of
 * a request ("Upstream returned invalid JSON"), so words that tell of
 * something failing behind the provider mean an outage whatever else they
 * hold. Only then is a sentence about the request looked for. Providers word
 * those freely, so what is matched is the shapes validation errors take. A
 * wording of no known shape is not read as blaming the request.
 */
export function blamesRequest(...said: (string | null)[]): boolean {
  const words = said.filter((part) => part !== null);
  return words.some((part) => REQUEST_NAMED.test(part)) ||
    (!words.some((part) => FAILURE_BEHIND.test(part)) && words.some((part) => REQUEST_DESCRIBED.test(part)));
}

/** Anthropic's and OpenAI's types and codes, Google's status, and Claude Code's own code. */
const REQUEST_NAMED = new RegExp("\\b(?:invalid_request(?:_error)?|INVALID_ARGUMENT|not_found_error|model_not_found|" +
  "(?:request|string)_too_(?:large|long)|context_length_exceeded|unsupported_(?:parameter|value)|invalid_(?:value|type)|missing_required_parameter)\\b", "i");

/** Something other than the request failing, or a limit that is the provider's own. */
const FAILURE_BEHIND = new RegExp([
  "\\b(?:unavailable|unreachable|overloaded|timed out|time-?out|deadline (?:exceeded|expired)|no such host|out of memory|crashed)\\b",
  "\\bconnection (?:was |is )?(?:refused|reset|closed|lost|error|failed|aborted|terminated)\\b|\\bbroken pipe\\b",
  // What the upstream said back, as against what it was sent.
  "\\b(?:returned|received|got|sent|gave|replied with|responded with) (?:an? |back )*(?:invalid|malformed|bad|unexpected|empty|unparseable|incomplete|truncated)\\b(?! request\\b)",
  "\\b(?:response|reply|body|payload|JSON|data|output) (?:received |returned )?from (?:the |an? )?(?:upstream|backend|provider|server|model|origin|worker)\\b",
  "\\b(?:upstream|backend|provider|server|model|origin|worker)(?:'s)? (?:response|reply|output)\\b|\\bresponse (?:body|payload|stream|JSON|was|is|could)\\b|\\bin (?:the )?response\\b",
  "\\bupstream (?:\\w+ )?(?:failed|failure|closed|disconnected|is down)\\b",
  "\\b(?:rate|quota|retries|per (?:second|minute|hour|day)|time limit)\\b"
].join("|"), "i");

/** Parameters of a request whose names nothing else would use. */
const PARAMETER = "(?:temperature|top_p|top_k|n_predict|max_tokens|max_completion_tokens|max_output_tokens|budget_tokens|stop_sequences|response_format|" +
  "response_mime_type|response_schema|tool_choice|tool_config|function_declarations|generation_config|output_config|reasoning_effort|" +
  "thinking_budget|thinking_level|frequency_penalty|presence_penalty|logprobs|top_logprobs|input_schema|cache_control)";
/** Ones whose names are ordinary words too, so they count at the head of a sentence or in quotation marks. */
const PLAIN_PARAMETER = "(?:messages|contents|tools|system|input|model|metadata|thinking|functions|stop|seed)";
/** A path into the request, and not a source file's name: `messages.0.content`, `contents[0].parts`. */
const PARAMETER_PATH = "(?:messages|contents|tools|system|input|metadata|thinking|functions)(?:\\.(?!(?:py|m?[jt]sx?|go|rs|java|rb|c|cc|cpp)\\b)\\w+|\\[\\d+\\])+";
/** What a request holds. */
const PART = "(?:prompt|input|request (?:body|payload|size|length)|body|payload|request entity|context|messages?|contents?|image|document|file|schema|system prompt)";
/** What a rule says of the thing it names. */
const RULE = "(?:must|cannot|can't|can not|can only|may not|may only|should|is (?:a )?required|are required|(?:is|are) not (?!available|ready|running|responding|loaded|loading|reachable)|" +
  "(?:does not|do not|doesn't|don't) (?:support|match|allow|accept|have|contain)|exceeds?|" +
  "(?:is|are) (?:invalid|incompatible|mutually|only|too|deprecated|unsupported)|expects?|requires?)";
const KIND = "(?:string|integer|number|boolean|bool|int|list|array|dictionary|dict|object|enum|base64)";

const REQUEST_DESCRIBED = new RegExp([
  // The request as a whole.
  "\\b(?:invalid|bad|malformed) request(?: error)?\\b(?! ids?\\b)",
  "\\brequest (?:is |was |body is )?(?:invalid|malformed|not valid)\\b",
  "\\b(?:invalid|malformed) (?:JSON )?(?:payload|(?:request )?body)\\b|\\b(?:invalid|malformed) JSON (?:in|format)\\b",
  "\\b(?:parse|decode|deserialize) (?:the |your )?(?:JSON )?(?:request|body of your request|JSON body)\\b",
  "\\brequest contains an invalid argument\\b",
  // A parameter of it, by a path, or a rule about one.
  `\\b${PARAMETER_PATH}`,
  `\\b${PARAMETER}\\b['"\`]?:? .{0,80}?\\b(?:${RULE}|(?:less|greater|more) than|not (?:allowed|supported|permitted)|[<>]=?)`,
  `\\b${PARAMETER}\\b['"\`]?: \\S+ [<>]`,
  `(?:^|[:.] |\\d{3} |['"\`])${PLAIN_PARAMETER}['"\`]?(?:: | )(?:[^.]{0,60} )?${RULE}\\b`,
  `['"\`]\\w+['"\`] (?:must|cannot|can only|may not|is required|is not (?:allowed|supported|permitted|valid))\\b`,
  "\\b(?:invalid|unknown|unsupported|unrecognized|unexpected|missing(?: required)?|extra) (?:request )?(?:parameter|argument|field|property|key|name|value|type|input|model)s?\\b(?!$)",
  "\\b(?:parameter|argument|field|property)s? (?:is|are) (?:required|missing|not (?:allowed|supported|permitted|valid))\\b",
  "\\bfield required\\b|\\bextra inputs are not permitted\\b",
  `\\binput should (?:be|have|match)\\b|\\bnot (?:a|of) (?:valid |type )['"]?${KIND}\\b|\\bexpected (?:an? )?${KIND}\\b`,
  // Things that may not go together, or must.
  "\\bcannot (?:both )?be (?:both )?(?:specified|used|set|combined|enabled|provided|passed)\\b|\\bcannot (?:specify|use|combine|set) both\\b",
  "\\bmutually exclusive\\b|\\b(?:only|exactly) one of\\b|\\bat least one (?:message|tool|content|part|of)\\b",
  "\\bfunction (?:call|response|declaration)s? (?:parts?|turn|name)\\b|\\bnumber of (?:function|tool) (?:response|call|result)",
  "\\btool_(?:use|result|call)s?\\W+(?:ids?|blocks?|messages?|must)\\b|\\brole ['\"`]?tool['\"`]?\\b|\\broles must alternate\\b",
  "\\bplease ensure (?:that )?(?:the |your )?(?:number|request|messages?|contents?|prompt|input|function|tool|schema|model|parameters?)\\b",
  // A bound.
  "\\b(?:less|greater|larger|smaller|more|longer|fewer) than (?:the )?(?:minimum|maximum)(?: allowed)?(?: value| length| size)? of \\d",
  "\\bmust (?:not be (?:empty|null|blank)|be non-empty|contain at least|have at least|be (?:one of|at least|at most|between|less than|greater than|followed by|preceded by|" +
    `(?:an? )?(?:valid )?(?:${KIND}|positive|valid)|[<>]))`,
  `\\b${PART}\\b.{0,20} (?:cannot|can't|may not|should not) be (?:empty|null|blank)\\b`,
  // Its length.
  `\\b${PART}(?: length)?(?: (?:is|are|was))? too (?:long|large|big)\\b`,
  `\\b(?:${PART}|tokens?)(?: \\S+){0,4} exceeds?\\b`,
  "\\bmax(?:imum)? (?:context|input|prompt|output) (?:length|window|size|tokens?)\\b",
  "\\bmaximum (?:allowed )?(?:number of )?(?:input |output |prompt )?tokens\\b",
  "\\bexceeds?(?: \\S+){0,3} (?:context|token) (?:length|limit|window|size|count)\\b",
  "\\breduce the length of\\b|\\brequest too large\\b",
  // What it asks for.
  "\\bunknown provider for model\\b",
  "\\bmodels?(?:/\\S+)?:? (?:\\S+ )?(?:does not exist|(?:is |was )?not (?:found|supported))\\b",
  "\\b(?:model|endpoint|parameter|tool|schema|image|format|media type|value)\\b.{0,60} (?:does not support|do(?:es)?n't support|(?:is|are) not (?:supported|permitted|allowed))\\b",
  "\\bcould not process (?:the )?(?:image|document|file)\\b"
].join("|"), "i");
