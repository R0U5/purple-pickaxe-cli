package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
)

const appName = "purple-pickaxe"

func main() {
	exe, err := os.Executable()
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s: cannot locate launcher: %v\n", appName, err)
		os.Exit(1)
	}
	dir := filepath.Dir(exe)
	if os.Getenv("PURPLE_PICKAXE_DATA_DIR") == "" {
		if appData := os.Getenv("APPDATA"); appData != "" {
			_ = os.Setenv("PURPLE_PICKAXE_DATA_DIR", appData+`\PurplePickaxe`)
		}
	}
	node := filepath.Join(dir, "node.exe")
	entry := filepath.Join(dir, "index.js")
	if _, err := os.Stat(node); err != nil {
		fmt.Fprintf(os.Stderr, "%s: bundled runtime not found: %s\n", appName, node)
		os.Exit(1)
	}
	if _, err := os.Stat(entry); err != nil {
		fmt.Fprintf(os.Stderr, "%s: entry point not found: %s\n", appName, entry)
		os.Exit(1)
	}

	args := os.Args[1:]
	for _, arg := range args {
		if arg == "--selftest" {
			cmd := exec.Command(node, "--version")
			cmd.Stdout = os.Stdout
			cmd.Stderr = os.Stderr
			if err := cmd.Run(); err != nil {
				fmt.Fprintf(os.Stderr, "%s: Node selftest failed: %v\n", appName, err)
				os.Exit(1)
			}
			cmd = exec.Command(node, entry, "--version")
			cmd.Stdout = os.Stdout
			cmd.Stderr = os.Stderr
			if err := cmd.Run(); err != nil {
				fmt.Fprintf(os.Stderr, "%s: app selftest failed: %v\n", appName, err)
				os.Exit(1)
			}
			return
		}
	}

	cmd := exec.Command(node, append([]string{entry}, args...)...)
	cmd.Dir = dir
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			os.Exit(exitErr.ExitCode())
		}
		fmt.Fprintf(os.Stderr, "%s: failed to run app: %v\n", appName, err)
		os.Exit(1)
	}
}