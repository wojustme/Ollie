//! Standalone `ollie-mcp` stdio MCP server binary.

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(ollie_mcp::run_stdio_from_args(&args));
}
