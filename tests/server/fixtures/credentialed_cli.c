/* Synthetic native CLI fixture. No network, workspace access, or credential output. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(int argc, char **argv) {
    char input[64];
    const char *token = getenv("EXAMPLE_API_KEY");
    if (argc != 4 || strcmp(argv[1], "lookup") || strcmp(argv[2], "docs.example.test") ||
        strcmp(argv[3], "42") || getenv("HTTPS_PROXY") || getenv("GITHUB_TOKEN")) return 1;
    if (!token) {
        if (!fgets(input, sizeof(input), stdin)) return 2;
        input[strcspn(input,"\n")] = '\0';
        token = input;
    }
    if (strcmp(token, "fixture-token-1234")) return 3;
    puts("{\"value\":42,\"hidden\":\"discarded\"}");
    return 0;
}
