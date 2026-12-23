/**
 * Whether a provider or a gateway that answered with a 5xx puts the fault on
 * the request itself: by a name for the error, or in a sentence. `said` are
 * its words and any names given to the error. The same request would meet
 * the same answer again, so that is no outage.
 *
 * Providers word such a refusal freely, so what is matched is the shapes
 * their validation errors take, each with a noun or a bound that ties it to
 * the request. An outage has near neighbours that must not match: a gateway's
 * timeout is a "context deadline exceeded", an "invalid JSON response" is the
 * upstream's, and "exceeded the maximum number of retries" is the gateway's.
 * A wording none of these shapes fits is not read as blaming the request.
 */
export function blamesRequest(...said: (string | null)[]): boolean {
  return said.some((words) => words !== null && REQUEST_AT_FAULT.test(words));
}

/** Parameters whose name opens a validation error: `max_tokens: 0 is less than the minimum of 1`. */
const PARAMETER = "(?:messages|contents|tools|tool_choice|tool_config|temperature|top_p|top_k|max_tokens|max_completion_tokens|" +
  "max_output_tokens|stop_sequences|response_format|generation_config|output_config|reasoning_effort|thinking)";
/** Parameters whose bare name is also an ordinary word, so only a path into one counts: `system.0.text`. */
const PARAMETER_PATH = "(?:messages|contents|tools|system|input|metadata|generation_config|output_config|thinking)(?:\\.\\w+|\\[\\d+\\])+";
const TOO_LONG = "(?:prompt|input|request|request body|body|payload|request entity|context|messages?|image|document|file|schema)";

const REQUEST_AT_FAULT = new RegExp([
  // Names: Anthropic's and OpenAI's types and codes, Google's statuses, Claude Code's own code.
  "\\b(?:invalid_request(?:_error)?|INVALID_ARGUMENT|not_found_error|model_not_found|(?:request|string)_too_(?:large|long)|" +
    "context_length_exceeded|unsupported_(?:parameter|value)|invalid_(?:value|type)|missing_required_parameter)\\b",
  // The request as a whole.
  "\\b(?:invalid|bad|malformed) request(?: error)?\\b(?! ids?\\b)",
  "\\brequest (?:is |was |body is )?(?:invalid|malformed|not valid)\\b",
  "\\b(?:invalid|malformed) (?:JSON|payload|request body|body)\\b(?!,? (?:response|reply|returned|received from|from)\\b)",
  "\\b(?:parse|decode|deserialize) (?:the |your )?(?:JSON )?(?:request|body of your request|JSON body)\\b",
  // One parameter of it, by name or by a path.
  `\\b${PARAMETER}: `,
  `\\b${PARAMETER_PATH}`,
  "\\b(?:invalid|unknown|unsupported|unrecognized|unexpected|missing(?: required)?|extra) (?:request )?(?:parameter|argument|field|property|key|name|value|input|model)s?\\b",
  "\\bfield required\\b|\\bextra inputs are not permitted\\b",
  "\\binput should (?:be|have|match)\\b|\\bnot a valid (?:string|integer|number|boolean|list|array|dictionary|object|enum)\\b",
  // A bound on it.
  "\\b(?:less|greater|larger|smaller|more|longer|fewer) than (?:the )?(?:minimum|maximum)(?: allowed)?(?: value| length| size)? of \\d",
  "\\bmust (?:not be empty|be non-empty|contain at least|have at least|be (?:one of|at least|at most|between|less than|greater than|(?:an? )?(?:string|integer|number|boolean|array|object|positive|valid)|[<>]))",
  "\\b(?:messages|prompt|content|input|contents)\\b.{0,20} (?:cannot|can't|may not|should not) be empty\\b",
  // Its length.
  `\\b${TOO_LONG}(?: length)?(?: (?:is|are|was))? too (?:long|large|big)\\b`,
  // A rate, a quota or a time that is exceeded is the provider's limit and not the request's length.
  "\\b(?:prompt|input|request (?:body|payload|size|length)|body|payload|messages?|image|document|file|schema|max_tokens|tokens?)" +
    "(?: (?!rate|per|quota|time)\\S+){0,4} exceeds? (?!.*\\b(?:rate|quota|time|per minute)\\b)",
  "\\bmax(?:imum)? (?:context|input|prompt|output) (?:length|window|size|tokens?)\\b",
  "\\bmaximum (?:allowed )?(?:number of )?(?:input |output |prompt )?tokens\\b",
  "\\bexceeds?(?: \\S+){0,3} (?:context|token) (?:length|limit|window|size|count)\\b",
  "\\breduce the length of\\b",
  // What it asks for.
  "\\bunknown provider for model\\b",
  "\\bmodels?(?:/\\S+)?:? (?:\\S+ )?(?:does not exist|(?:is |was )?not (?:found|supported))\\b",
  "\\b(?:model|endpoint|parameter|tool|schema|image|format|media type|value)\\b.{0,60} (?:does not support|do(?:es)?n't support|(?:is|are) not (?:supported|permitted|allowed))\\b",
  "\\btool_(?:use|result|call)\\W+(?:ids?|blocks?)\\b",
  "\\broles must alternate\\b|\\bcould not process (?:the )?(?:image|document|file)\\b"
].join("|"), "i");
