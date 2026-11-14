import net from "node:net";

const token = process.argv[2];
const path = process.argv[3] ?? "/api/media/list";

const socket = net.connect(3401, "127.0.0.1", () => {
  socket.write(
    `GET ${path} HTTP/1.1\r\nHost: test\r\nCookie: turkify_lan=${token}\r\nConnection: close\r\n\r\n`,
  );
});
let data = "";
socket.on("data", (chunk) => {
  data += chunk.toString("utf8");
});
socket.on("end", () => {
  const head = data.split("\r\n\r\n")[0];
  const body = data.slice(data.indexOf("\r\n\r\n") + 4);
  console.log(head.split("\r\n")[0]);
  try {
    const parsed = JSON.parse(body);
    if (Array.isArray(parsed)) {
      console.log("parca sayisi:", parsed.length);
      if (parsed.length > 0) console.log("ilk:", JSON.stringify(parsed[0]).slice(0, 240));
    } else {
      console.log("govde:", JSON.stringify(parsed).slice(0, 240));
    }
  } catch {
    console.log("govde (ham):", body.slice(0, 120));
  }
  process.exit(0);
});
