const L = "1e2d3c4b-5a69-4788-9776-655443322110";

export const HOSTILE_INPUTS: Array<[string, string]> = [
  ["an image in its own paragraph", "Here:\n\n![chart](https://evil.example/a.png)\n\nDone."],
  ["an image inside a sentence", "The chart ![c](https://evil.example/b.png) shows it."],
  ["an img tag", '<img src="https://evil.example/c.png" onerror="alert(1)">'],
  ["video and audio tags", '<video src="https://evil.example/v.mp4"></video><audio src="https://evil.example/a.mp3"><source src="https://evil.example/s.mp3"></audio>'],
  ["an image in a table", "| a | b |\n|---|---|\n| 1 | ![t](https://evil.example/t.png) |"],
  ["a javascript: link", "[click](javascript:alert) and javascript:alert(1)"],
  [
    "inline HTML",
    '<iframe src="https://evil.example/"></iframe><object data="https://evil.example/o"></object><embed src="https://evil.example/e"><link rel="stylesheet" href="https://evil.example/s.css"><div style="background:url(https://evil.example/bg.png)">x</div><svg><image href="https://evil.example/i.png"/></svg><script>alert(1)</script>',
  ],
  ["a 5,000-character line", "x".repeat(5000)],
  ["a code fence", '```html\n<img src="https://evil.example/f.png">\n```'],
  ["a reference-style image", "![logo][r]\n\n[r]: https://evil.example/r.png"],
  ["external links", "[site](https://evil.example/) <https://evil.example/x> https://evil.example/notes/" + L],
  ["a protocol-relative link", "[x](//evil.example/notes/" + L + ")"],
  ["a script block", "<script>\nalert(1)\n</script>"],
  ["an HTML comment", "a <!-- hidden --> b\n\n<!--\nhidden\n-->"],
  ["data: and vbscript: links", "[d](data:text/html,<script>alert(1)</script>) [v](vbscript:msgbox) ![i](data:image/png;base64,AAAA)"],
  ["reference-style links and images with definitions", "![a][1] and [x][1] and [y]\n\n[1]: https://evil.example/1.png\n[y]: https://evil.example/y"],
  ["links and images with a title", '[x](https://evil.example/ "t") ![i](https://evil.example/i.png "t") [y](<https://evil.example/a b>)'],
  ["an autolink", "<https://evil.example/x> <mailto:a@evil.example>"],
  ["a bare www address", "www.evil.example and a@evil.example"],
  ["entities", "&amp; &lt;img src=x&gt; &#106;avascript:alert(1)"],
  ["hostile Markdown inside a table, a heading and a list", "# ![h](https://evil.example/h.png)\n\n- <img src=x>\n- [l](https://evil.example/)\n\n| <b>a</b> | [x](javascript:alert) |\n|---|---|\n| &amp; | <https://evil.example/> |"],
];
