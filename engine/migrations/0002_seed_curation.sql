-- 0002_seed_curation.sql — lossless migration of the current PROJECTS constant
-- from D:\Documents\Portfolio\portfolio.jsx (read-only; that file is unchanged).
-- Every PROJECTS field is represented: id -> curation.slug, name -> display_name,
-- category -> category, tagline -> tagline, years -> years, featured -> featured,
-- stages -> stages, description -> description, detail -> detail, stack -> stack,
-- link -> split into repoUrl (fact: projects.html_url) + curation.show_repo_link
-- / show_demo_link visibility flags (see contract/v1.projects.schema.json).
-- GitHub fact columns (html_url, homepage, created/pushed dates, default_branch)
-- are the real values from the GitHub API on 2026-12-29.
-- pinned_order seeds from PROJECTS array order; the true GitHub pin order stays
-- unverified until step 6a (no GitHub credential exists right now).
-- Visibility: today's display = repo button only on trtllm-ui, no demo buttons.
-- show_repo_link/show_demo_link are seeded EXPLICITLY (not NULL) so step 5 can
-- reproduce today's display exactly; new pins seed no curation row (NULL = show
-- whatever exists).

INSERT INTO projects
  (repo_id, full_name, repo_name, html_url, homepage, github_description,
   default_branch, pinned, pinned_order, publish_state, unpublish_reason,
   github_created_at, github_pushed_at, last_seen_at)
VALUES
  (1221532936, 'sathwik2021/nlp_chatbot_enhanced', 'nlp_chatbot_enhanced',
   'https://github.com/sathwik2021/nlp_chatbot_enhanced', NULL, NULL,
   'main', true, 1, 'published', NULL,
   '2026-04-26T10:46:13Z', '2026-07-04T13:27:44Z', now()),
  (1201136119, 'sathwik2021/mangamaker', 'mangamaker',
   'https://github.com/sathwik2021/mangamaker', 'https://mangamaker.vercel.app', NULL,
   'main', true, 2, 'published', NULL,
   '2026-04-04T09:01:48Z', '2026-08-01T13:05:46Z', now()),
  (1312728617, 'sathwik2021/codex-council', 'codex-council',
   'https://github.com/sathwik2021/codex-council', NULL, NULL,
   'main', true, 3, 'published', NULL,
   '2026-07-26T11:07:50Z', '2026-07-26T14:25:02Z', now()),
  (1144869684, 'sathwik2021/smart-cctv-tracker', 'smart-cctv-tracker',
   'https://github.com/sathwik2021/smart-cctv-tracker', NULL, NULL,
   'main', true, 4, 'published', NULL,
   '2026-01-29T06:20:23Z', '2026-07-05T17:30:40Z', now()),
  (1330410351, 'sathwik2021/trtllm-ui', 'trtllm-ui',
   'https://github.com/sathwik2021/trtllm-ui', NULL, NULL,
   'main', true, 5, 'published', NULL,
   '2026-08-11T02:12:36Z', '2026-12-23T06:14:06Z', now())
ON CONFLICT (repo_id) DO NOTHING;

INSERT INTO curation
  (repo_id, slug, display_name, category, tagline, years, description, detail,
   stages, featured, sort_order, hidden, stack, demo_url, show_repo_link, show_demo_link)
VALUES
  (1221532936, 'nexus', 'NexusAI', 'AI & NLP',
   'AI chatbot with NLP & multimodal input', '2025–2026',
   'A full-stack chatbot that pairs Groq and Gemini with automatic provider failover, streams responses over SSE, and accepts voice, image, and file uploads through PyMuPDF.',
   'Every conversation and its NLP metadata lands in a normalized MySQL schema via SQLAlchemy. The pipeline was stress-tested against adversarial and malformed input on purpose — it needed to stay up when a provider didn''t.',
   '["Multimodal Input", "Provider Failover", "NLP Logging"]'::jsonb,
   true, 1, false,
   '["Python", "Flask", "Groq API", "Gemini API", "MySQL", "SQLAlchemy", "PyMuPDF"]'::jsonb,
   NULL, false, false),

  (1201136119, 'manga', 'AI Manga Generation Pipeline', 'AI & NLP',
   'Text-to-manga system', '2025–2026',
   'A 3-stage GPU pipeline: Gemini extracts narrative beats from a story, a 20-rule layout engine composes the page, and a LoRA fine-tuned Stable Diffusion 1.5 model renders each panel.',
   'The LoRA was trained on Manga109 across 15,500 steps on a Kaggle dual-T4 setup — including tracking down a symlink cache corruption bug that only showed up mid-run.',
   '["Narrative Beats", "Layout Engine", "LoRA Diffusion"]'::jsonb,
   true, 2, false,
   '["Python", "Flask", "Stable Diffusion 1.5", "LoRA", "Gemini API", "OpenCV", "Pillow", "Hugging Face"]'::jsonb,
   NULL, false, false),

  (1312728617, 'codex', 'Codex Council', 'AI & NLP',
   'Multi-agent LLM code review pipeline', '2026',
   'Routes codebase queries to specialist teams — security, architecture, bugs, optimization — through a Generator → Critic → Verifier debate loop, so no single model gets the final word.',
   'Backed by a 6-provider LLM fallback chain with automatic key rotation. Along the way: a JSON-escaping failure and a provider-naming collision that was silently disabling an entire team without erroring.',
   '["Generator", "Critic", "Verifier"]'::jsonb,
   true, 3, false,
   '["Python", "Ollama", "Groq", "Gemini", "Mistral", "OpenRouter"]'::jsonb,
   NULL, false, false),

  (1144869684, 'cctv', 'Smart CCTV Tracker', 'Computer Vision',
   'Multi-video object tracker', '2026',
   'A continuous object tracker that follows a target across multiple video files, not just one clip — built for surveillance, wildlife footage, and sports analysis.',
   'Combines YOLOv8 detection with OpenCV''s CSRT/KCF/MOSSE trackers, and falls back to YOLO plus histogram matching when a target is lost. Tracking state is saved and resumed automatically between runs.',
   '["YOLOv8 Detect", "CSRT Track", "Recovery"]'::jsonb,
   false, 4, false,
   '["Python", "OpenCV", "YOLOv8", "Ultralytics", "NumPy"]'::jsonb,
   NULL, false, false),

  (1330410351, 'trtllm-ui', 'TensorRT-LLM Control Panel', 'Infra & Tooling',
   'Localhost orchestrator for TensorRT-LLM', '2026',
   'A FastAPI-based localhost control panel for running TensorRT-LLM: model discovery, command generation, Docker deployment lifecycle, GPU polling, and a basic chat/test UI.',
   'Deliberately scoped to v1 — no auth, no HF downloads, no engine building or quantization. Docker publishes ports to 127.0.0.1 only while TensorRT-LLM binds 0.0.0.0 inside the container, kept that way on purpose for the container network.',
   '["Model Discovery", "Docker Deploy", "GPU Monitor"]'::jsonb,
   false, 5, false,
   '["Python", "FastAPI", "Docker", "TensorRT-LLM", "Uvicorn"]'::jsonb,
   NULL, true, false)
ON CONFLICT (repo_id) DO NOTHING;
