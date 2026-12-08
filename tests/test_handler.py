import unittest
from unittest.mock import patch, MagicMock, Mock
import sys
import os
import json
import base64

# handler.py lives at the repository root; it imports network_volume as a
# sibling module (both are ADDed to / in the Docker image), which lives in
# src/ in the repository — so both directories must be importable.
_REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.join(_REPO_ROOT, "src"))
sys.path.insert(0, _REPO_ROOT)
import handler


def _make_object_info():
    """A minimal /object_info payload covering the loaders under test."""
    return {
        "CheckpointLoaderSimple": {
            "input": {
                "required": {
                    "ckpt_name": [
                        ["sd_xl_base_1.0.safetensors", "subdir/anime_v2.safetensors"],
                        {},
                    ]
                }
            }
        },
        "LoraLoader": {
            "input": {
                "required": {
                    "lora_name": [["detail_tweaker.safetensors"], {}],
                    "model": ["MODEL"],
                    "clip": ["CLIP"],
                }
            }
        },
        "VAELoader": {
            "input": {"required": {"vae_name": [["sdxl_vae.safetensors"], {}]}}
        },
        "DualCLIPLoader": {
            "input": {
                "required": {
                    "clip_name1": [["clip_l.safetensors"], {}],
                    "clip_name2": [["t5xxl_fp16.safetensors"], {}],
                }
            }
        },
        "UNETLoader": {
            "input": {"required": {"unet_name": [["flux1-dev.safetensors"], {}]}}
        },
        "UpscaleModelLoader": {
            "input": {"required": {"model_name": [["4x_ultrasharp.pth"], {}]}}
        },
        "LoadImage": {
            "input": {"required": {"image": [["example.png"], {}]}}
        },
    }


def _mock_object_info_response(object_info):
    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.json.return_value = object_info
    return mock_response


class TestValidateInput(unittest.TestCase):
    def test_valid_input_with_workflow_only(self):
        input_data = {"workflow": {"key": "value"}}
        validated_data, error = handler.validate_input(input_data)
        self.assertIsNone(error)
        self.assertEqual(
            validated_data,
            {
                "workflow": {"key": "value"},
                "workflow_template": None,
                "images": None,
                "comfy_org_api_key": None,
            },
        )

    def test_valid_input_with_workflow_and_images(self):
        input_data = {
            "workflow": {"key": "value"},
            "images": [{"name": "image1.png", "image": "base64string"}],
        }
        validated_data, error = handler.validate_input(input_data)
        self.assertIsNone(error)
        self.assertEqual(validated_data["workflow"], input_data["workflow"])
        self.assertEqual(validated_data["images"], input_data["images"])

    def test_input_missing_workflow(self):
        input_data = {"images": [{"name": "image1.png", "image": "base64string"}]}
        validated_data, error = handler.validate_input(input_data)
        self.assertIsNotNone(error)
        self.assertEqual(error, "Missing 'workflow' parameter")

    def test_input_with_invalid_images_structure(self):
        input_data = {
            "workflow": {"key": "value"},
            "images": [{"name": "image1.png"}],  # Missing 'image' key
        }
        validated_data, error = handler.validate_input(input_data)
        self.assertIsNotNone(error)
        self.assertEqual(
            error, "'images' must be a list of objects with 'name' and 'image' keys"
        )

    def test_invalid_json_string_input(self):
        input_data = "invalid json"
        validated_data, error = handler.validate_input(input_data)
        self.assertIsNotNone(error)
        self.assertEqual(error, "Invalid JSON format in input")

    def test_valid_json_string_input(self):
        input_data = '{"workflow": {"key": "value"}}'
        validated_data, error = handler.validate_input(input_data)
        self.assertIsNone(error)
        self.assertEqual(validated_data["workflow"], {"key": "value"})

    def test_empty_input(self):
        input_data = None
        validated_data, error = handler.validate_input(input_data)
        self.assertIsNotNone(error)
        self.assertEqual(error, "Please provide input")


class TestServerAndQueue(unittest.TestCase):
    @patch("handler.requests.get")
    def test_check_server_server_up(self, mock_requests):
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_requests.return_value = mock_response

        result = handler.check_server("http://127.0.0.1:8188", 1, 50)
        self.assertTrue(result)

    @patch("handler._is_comfyui_process_alive", return_value=None)
    @patch("handler.requests.get")
    def test_check_server_server_down(self, mock_requests, mock_alive):
        mock_requests.side_effect = handler.requests.RequestException()
        result = handler.check_server("http://127.0.0.1:8188", 1, 50)
        self.assertFalse(result)

    @patch("handler.requests.post")
    def test_queue_workflow(self, mock_post):
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_response.json.return_value = {"prompt_id": "123"}
        mock_post.return_value = mock_response

        result = handler.queue_workflow({"1": {"class_type": "X"}}, "client-1")
        self.assertEqual(result, {"prompt_id": "123"})

    @patch("handler.requests.get")
    def test_get_history(self, mock_get):
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_response.json.return_value = {"key": "value"}
        mock_get.return_value = mock_response

        result = handler.get_history("123")
        self.assertEqual(result, {"key": "value"})
        mock_get.assert_called_with("http://127.0.0.1:8188/history/123", timeout=30)


class TestUploadImages(unittest.TestCase):
    @patch("handler.requests.post")
    def test_upload_images_successful(self, mock_post):
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_post.return_value = mock_response

        test_image_data = base64.b64encode(b"Test Image Data").decode("utf-8")
        images = [{"name": "test_image.png", "image": test_image_data}]

        responses = handler.upload_images(images)
        self.assertEqual(responses["status"], "success")

    @patch("handler.requests.post")
    def test_upload_images_failed(self, mock_post):
        mock_response = MagicMock()
        mock_response.status_code = 400
        mock_response.raise_for_status.side_effect = handler.requests.RequestException(
            "400 Client Error"
        )
        mock_post.return_value = mock_response

        test_image_data = base64.b64encode(b"Test Image Data").decode("utf-8")
        images = [{"name": "test_image.png", "image": test_image_data}]

        responses = handler.upload_images(images)
        self.assertEqual(responses["status"], "error")


class TestGetAvailableModels(unittest.TestCase):
    @patch("handler.requests.get")
    def test_returns_all_model_types(self, mock_get):
        mock_get.return_value = _mock_object_info_response(_make_object_info())
        available = handler.get_available_models()
        self.assertEqual(
            available["checkpoints"],
            ["sd_xl_base_1.0.safetensors", "subdir/anime_v2.safetensors"],
        )
        self.assertEqual(available["loras"], ["detail_tweaker.safetensors"])
        self.assertEqual(available["vae"], ["sdxl_vae.safetensors"])
        self.assertEqual(
            available["text_encoders"],
            ["clip_l.safetensors", "t5xxl_fp16.safetensors"],
        )
        self.assertEqual(available["diffusion_models"], ["flux1-dev.safetensors"])
        self.assertEqual(available["upscale_models"], ["4x_ultrasharp.pth"])

    @patch("handler.requests.get")
    def test_returns_empty_dict_when_unreachable(self, mock_get):
        mock_get.side_effect = handler.requests.RequestException("boom")
        self.assertEqual(handler.get_available_models(), {})


class TestValidateWorkflowModels(unittest.TestCase):
    def _validate(self, workflow, object_info=None):
        with patch("handler.requests.get") as mock_get:
            mock_get.return_value = _mock_object_info_response(
                object_info if object_info is not None else _make_object_info()
            )
            return handler.validate_workflow_models(workflow)

    def test_all_references_present(self):
        workflow = {
            "1": {
                "class_type": "CheckpointLoaderSimple",
                "inputs": {"ckpt_name": "sd_xl_base_1.0.safetensors"},
            },
            "2": {
                "class_type": "LoraLoader",
                "inputs": {"lora_name": "detail_tweaker.safetensors", "model": ["1", 0]},
            },
            "3": {"class_type": "KSampler", "inputs": {"seed": 42}},
        }
        self.assertIsNone(self._validate(workflow))

    def test_subfolder_relative_name_present(self):
        workflow = {
            "1": {
                "class_type": "CheckpointLoaderSimple",
                "inputs": {"ckpt_name": "subdir/anime_v2.safetensors"},
            }
        }
        self.assertIsNone(self._validate(workflow))

    def test_missing_checkpoint(self):
        workflow = {
            "4": {
                "class_type": "CheckpointLoaderSimple",
                "inputs": {"ckpt_name": "does_not_exist.safetensors"},
            }
        }
        error = self._validate(workflow)
        self.assertIsNotNone(error)
        self.assertIn("does_not_exist.safetensors", error)
        self.assertIn("checkpoints", error)
        self.assertIn("/runpod-volume/models/checkpoints/", error)
        self.assertIn("sd_xl_base_1.0.safetensors", error)  # lists available

    def test_multiple_missing_models_reported_together(self):
        workflow = {
            "1": {
                "class_type": "LoraLoader",
                "inputs": {"lora_name": "missing_lora.safetensors"},
            },
            "2": {
                "class_type": "VAELoader",
                "inputs": {"vae_name": "missing_vae.safetensors"},
            },
            "3": {
                "class_type": "DualCLIPLoader",
                "inputs": {
                    "clip_name1": "missing_clip.safetensors",
                    "clip_name2": "t5xxl_fp16.safetensors",
                },
            },
        }
        error = self._validate(workflow)
        self.assertIsNotNone(error)
        self.assertIn("missing_lora.safetensors", error)
        self.assertIn("/runpod-volume/models/loras/", error)
        self.assertIn("missing_vae.safetensors", error)
        self.assertIn("/runpod-volume/models/vae/", error)
        self.assertIn("missing_clip.safetensors", error)
        self.assertIn("/runpod-volume/models/clip/", error)
        # the valid second clip must not be reported
        self.assertNotIn("'t5xxl_fp16.safetensors' not found", error)

    def test_list_placeholder_gets_specific_message(self):
        workflow = {
            "1": {
                "class_type": "CheckpointLoaderSimple",
                "inputs": {"ckpt_name": "__list__"},
            }
        }
        error = self._validate(workflow)
        self.assertIsNotNone(error)
        self.assertIn("placeholder", error)
        self.assertIn("__list__", error)
        self.assertIn("UI default", error)

    def test_case_mismatch_gets_hint(self):
        workflow = {
            "1": {
                "class_type": "CheckpointLoaderSimple",
                "inputs": {"ckpt_name": "SD_XL_Base_1.0.safetensors"},
            }
        }
        error = self._validate(workflow)
        self.assertIsNotNone(error)
        self.assertIn("case-sensitive", error)
        self.assertIn("sd_xl_base_1.0.safetensors", error)

    def test_linked_inputs_are_skipped(self):
        workflow = {
            "1": {
                "class_type": "LoraLoader",
                "inputs": {"lora_name": ["7", 0], "model": ["1", 0]},
            }
        }
        self.assertIsNone(self._validate(workflow))

    def test_unregistered_loader_is_skipped(self):
        # UnetLoaderGGUF is a known loader type but not present in this
        # ComfyUI build's /object_info — leave it to ComfyUI's validation.
        workflow = {
            "1": {
                "class_type": "UnetLoaderGGUF",
                "inputs": {"unet_name": "whatever.gguf"},
            }
        }
        self.assertIsNone(self._validate(workflow))

    def test_missing_input_image(self):
        workflow = {
            "1": {
                "class_type": "LoadImage",
                "inputs": {"image": "/runpod-volume/not_uploaded.png"},
            }
        }
        error = self._validate(workflow)
        self.assertIsNotNone(error)
        self.assertIn("/runpod-volume/not_uploaded.png", error)
        self.assertIn("images", error)

    def test_annotated_image_reference_is_skipped(self):
        workflow = {
            "1": {
                "class_type": "LoadImage",
                "inputs": {"image": "result.png [output]"},
            }
        }
        self.assertIsNone(self._validate(workflow))

    def test_fails_open_when_object_info_unreachable(self):
        workflow = {
            "1": {
                "class_type": "CheckpointLoaderSimple",
                "inputs": {"ckpt_name": "does_not_exist.safetensors"},
            }
        }
        with patch("handler.requests.get") as mock_get:
            mock_get.side_effect = handler.requests.RequestException("network blip")
            self.assertIsNone(handler.validate_workflow_models(workflow))


class TestHandlerPreflightOrdering(unittest.TestCase):
    """The pre-flight must run before queue_workflow and not block valid jobs."""

    @patch("handler.queue_workflow")
    @patch("handler.check_server", return_value=True)
    @patch("handler.requests.get")
    def test_preflight_failure_short_circuits_queue(
        self, mock_get, mock_check_server, mock_queue
    ):
        mock_get.return_value = _mock_object_info_response(_make_object_info())
        job = {
            "id": "job-1",
            "input": {
                "workflow": {
                    "1": {
                        "class_type": "CheckpointLoaderSimple",
                        "inputs": {"ckpt_name": "missing.safetensors"},
                    }
                }
            },
        }
        result = handler.handler(job)
        self.assertIn("error", result)
        self.assertIn("missing.safetensors", result["error"])
        mock_queue.assert_not_called()

    @patch("handler.get_history")
    @patch("handler.queue_workflow")
    @patch("handler.websocket.WebSocket")
    @patch("handler.check_server", return_value=True)
    @patch("handler.requests.get")
    def test_valid_workflow_reaches_queue_unchanged(
        self, mock_get, mock_check_server, mock_ws_cls, mock_queue, mock_history
    ):
        mock_get.return_value = _mock_object_info_response(_make_object_info())
        mock_queue.return_value = {"prompt_id": "abc"}
        mock_history.return_value = {"abc": {"outputs": {"9": {"images": []}}}}

        mock_ws = MagicMock()
        mock_ws.recv.return_value = json.dumps(
            {"type": "executing", "data": {"node": None, "prompt_id": "abc"}}
        )
        mock_ws_cls.return_value = mock_ws

        workflow = {
            "1": {
                "class_type": "CheckpointLoaderSimple",
                "inputs": {"ckpt_name": "sd_xl_base_1.0.safetensors"},
            }
        }
        job = {"id": "job-2", "input": {"workflow": workflow}}
        result = handler.handler(job)

        self.assertNotIn("error", result)
        mock_queue.assert_called_once()
        self.assertEqual(mock_queue.call_args[0][0], workflow)


class TestOptionListParsing(unittest.TestCase):
    """Loader inputs may carry further option args before/after the file list."""

    def test_file_list_first(self):
        spec = [["a.safetensors", "b.safetensors"], {}]
        self.assertEqual(handler._parse_model_path_argument(spec), -2)

    def test_file_list_after_dtype_options(self):
        # UnetLoaderGGUF: [dequant_dtype, patch_dtype, [files], {}]
        spec = [["fp16", "bf16"], [], ["a.gguf"], {}]
        self.assertEqual(handler._parse_model_path_argument(spec), -2)

    def test_non_option_spec(self):
        self.assertIsNone(handler._parse_model_path_argument(["INT", {}]))
        self.assertIsNone(handler._parse_model_path_argument([]))

    @patch("handler.requests.get")
    def test_gguf_loader_options_are_listed(self, mock_get):
        object_info = {
            "UnetLoaderGGUF": {
                "input": {
                    "required": {
                        "unet_name": [["fp16", "bf16"], [], ["model.gguf"], {}]
                    }
                }
            }
        }
        mock_get.return_value = _mock_object_info_response(object_info)
        self.assertEqual(
            handler.get_available_models(),
            {"diffusion_models": ["model.gguf"]},
        )


class TestMinimaxH3WorkflowValidation(unittest.TestCase):
    """A MiniMax H3 workflow validates against the image's native loaders."""

    def _object_info(self):
        return {
            "UNETLoader": {
                "input": {
                    "required": {
                        "unet_name": [
                            [
                                "Sulphur3_10ErosMax_SingularityV2_TriPRISM_TurboFusion_realism_pruned_w6a8_g32.safetensors"
                            ],
                            {"tooltip": "The diffusion model."},
                        ],
                        "weight_dtype": [["default", "fp8_e4m3fn"]],
                    }
                }
            },
            "CLIPLoader": {
                "input": {
                    "required": {
                        "clip_name": [
                            ["qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"],
                            {"tooltip": "model"},
                        ],
                        "type": ["minimax", {"tooltip": "type"}],
                        "device": [["default", "cpu"]],
                    }
                }
            },
            "VAELoader": {
                "input": {
                    "required": {
                        "vae_name": [
                            [
                                "minimax_h3_video_vae_int8_convrot.safetensors",
                                "minimax_h3_audio_vae_fp32.safetensors",
                            ],
                            {},
                        ]
                    }
                }
            },
            "LoadImage": {
                "input": {"required": {"image": [["example.png"], {}]}}
            },
        }

    def _validate(self, workflow):
        with patch("handler.requests.get") as mock_get:
            mock_get.return_value = _mock_object_info_response(self._object_info())
            return handler.validate_workflow_models(workflow)

    def test_bundled_template_is_valid(self):
        with open(
            os.path.join(_REPO_ROOT, "workflows", "minimax_h3_sulphur3_i2v.json")
        ) as f:
            workflow = json.load(f)
        self.assertIsNone(self._validate(workflow))

    def test_missing_text_encoder_names_the_volume_dir(self):
        workflow = {
            "3": {
                "class_type": "CLIPLoader",
                "inputs": {
                    "clip_name": "qwen3vl_32b.safetensors",
                    "type": "minimax",
                    "device": "default",
                },
            }
        }
        error = self._validate(workflow)
        self.assertIsNotNone(error)
        self.assertIn("qwen3vl_32b.safetensors", error)
        self.assertIn("/runpod-volume/models/clip/", error)


class TestWorkflowTemplate(unittest.TestCase):
    def setUp(self):
        import tempfile

        self.tmpdir = tempfile.mkdtemp()
        self.patch = patch.object(handler, "COMFY_INPUT_DIR", self.tmpdir)
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        import shutil

        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def _write(self, name, payload):
        with open(os.path.join(self.tmpdir, name), "w") as f:
            json.dump(payload, f)

    def test_loads_template(self):
        self._write("t.json", {"1": {"class_type": "KSampler", "inputs": {}}})
        error, workflow = handler._load_workflow_template("t.json")
        self.assertIsNone(error)
        self.assertIn("1", workflow)

    def test_missing_template_lists_available(self):
        self._write("other.json", {})
        error, workflow = handler._load_workflow_template("t.json")
        self.assertIsNone(workflow)
        self.assertIn("t.json", error)
        self.assertIn("other.json", error)

    def test_rejects_path_traversal(self):
        error, _ = handler._load_workflow_template("../t.json")
        self.assertIn("bare file name", error)

    def test_rejects_non_json(self):
        error, _ = handler._load_workflow_template("t.txt")
        self.assertIn(".json", error)

    def test_validate_input_template_only(self):
        validated, error = handler.validate_input({"workflow_template": "t.json"})
        self.assertIsNone(error)
        self.assertIsNone(validated["workflow"])
        self.assertEqual(validated["workflow_template"], "t.json")

    def test_validate_input_rejects_both(self):
        _, error = handler.validate_input(
            {"workflow": {"1": {}}, "workflow_template": "t.json"}
        )
        self.assertIn("not both", error)

    def test_validate_input_rejects_non_string_template(self):
        _, error = handler.validate_input({"workflow_template": 5})
        self.assertIn("string", error)

    @patch("handler.check_server", return_value=False)
    @patch("handler.requests.get")
    def test_handler_loads_template(self, mock_get, _check_server):
        self._write("t.json", {"1": {"class_type": "KSampler", "inputs": {}}})
        mock_get.side_effect = handler.requests.RequestException("no ComfyUI")
        job = {"id": "job-tpl", "input": {"workflow_template": "t.json"}}
        result = handler.handler(job)
        # The template resolved; the job stops at the ComfyUI reachability check.
        self.assertIn("not reachable", result["error"])

    @patch("handler.check_server", return_value=False)
    @patch("handler.requests.get")
    def test_handler_reports_missing_template(self, mock_get, _check_server):
        mock_get.side_effect = handler.requests.RequestException("no ComfyUI")
        job = {"id": "job-tpl", "input": {"workflow_template": "nope.json"}}
        result = handler.handler(job)
        self.assertIn("nope.json", result["error"])
        self.assertIn("not found", result["error"])


class TestOutputKinds(unittest.TestCase):
    def test_classify(self):
        self.assertEqual(handler._output_kind("a_00001_.mp4"), "videos")
        self.assertEqual(handler._output_kind("a.flac"), "audio")
        self.assertEqual(handler._output_kind("a_00001_.png"), "images")
        self.assertEqual(handler._output_kind(None), "images")

    def test_content_types(self):
        self.assertEqual(handler.CONTENT_TYPES[".mp4"], "video/mp4")
        self.assertEqual(handler.CONTENT_TYPES[".webm"], "video/webm")

    @patch("handler.get_image_data", return_value=b"vid-bytes")
    def test_collect_video_as_base64(self, mock_get):
        errors = []
        with patch.dict(os.environ, {"BUCKET_ENDPOINT_URL": ""}, clear=False):
            os.environ.pop("BUCKET_ENDPOINT_URL", None)
            result = handler._collect_output_file(
                "job-1",
                "videos",
                "16",
                {
                    "filename": "minimax_h3_00001_.mp4",
                    "subfolder": "minimax_h3",
                    "type": "output",
                    "frame_rate": 24,
                },
                errors,
            )
        self.assertEqual(errors, [])
        self.assertEqual(result["filename"], "minimax_h3_00001_.mp4")
        self.assertEqual(result["videos"], "base64")
        self.assertEqual(
            base64.b64decode(result["data"]), b"vid-bytes"
        )
        # Videos get the long fetch timeout.
        self.assertEqual(mock_get.call_args.kwargs["timeout"], handler.VIDEO_FETCH_TIMEOUT_S)

    @patch("handler.get_image_data", return_value=None)
    def test_collect_fetch_failure_is_recorded(self, _mock_get):
        errors = []
        result = handler._collect_output_file(
            "job-1", "videos", "16", {"filename": "x.mp4", "type": "output"}, errors
        )
        self.assertIsNone(result)
        self.assertEqual(len(errors), 1)

    def test_collect_skips_temp_files(self):
        errors = []
        result = handler._collect_output_file(
            "job-1", "images", "9", {"filename": "x.png", "type": "temp"}, errors
        )
        self.assertIsNone(result)
        self.assertEqual(errors, [])

    @patch("handler.rp_upload.upload_file_to_bucket", return_value="https://s3/x.mp4")
    @patch("handler.get_image_data", return_value=b"vid-bytes")
    def test_collect_video_to_s3_uses_video_content_type(self, _get, mock_upload):
        errors = []
        with patch.dict(os.environ, {"BUCKET_ENDPOINT_URL": "https://s3.example"}):
            result = handler._collect_output_file(
                "job-1", "videos", "16", {"filename": "x.mp4", "type": "output"}, errors
            )
        self.assertEqual(errors, [])
        self.assertEqual(result["videos"], "s3_url")
        self.assertEqual(result["data"], "https://s3/x.mp4")
        kwargs = mock_upload.call_args.kwargs
        self.assertEqual(kwargs["extra_args"]["ContentType"], "video/mp4")
        self.assertIn("job-1", kwargs["prefix"])


class TestVideoJobResult(unittest.TestCase):
    """handler() returns a SaveVideo output under 'videos', not 'images'."""

    @patch("handler.get_history")
    @patch("handler.queue_workflow")
    @patch("handler.websocket.WebSocket")
    @patch("handler.check_server", return_value=True)
    @patch("handler.requests.get")
    def test_video_output_is_returned_as_video(
        self, mock_get, _check, mock_ws_cls, mock_queue, mock_history
    ):
        os.environ.pop("BUCKET_ENDPOINT_URL", None)
        mock_get.return_value = _mock_object_info_response(_make_object_info())
        mock_queue.return_value = {"prompt_id": "abc"}
        mock_history.return_value = {
            "abc": {
                "outputs": {
                    "16": {
                        "images": [
                            {
                                "filename": "clip_00001_.mp4",
                                "subfolder": "minimax_h3",
                                "type": "output",
                            }
                        ],
                        "animated": [True],
                    }
                }
            }
        }
        mock_ws = MagicMock()
        mock_ws.recv.return_value = json.dumps(
            {"type": "executing", "data": {"node": None, "prompt_id": "abc"}}
        )
        mock_ws_cls.return_value = mock_ws
        with patch("handler.get_image_data", return_value=b"vid"):
            job = {
                "id": "job-3",
                "input": {
                    "workflow": {
                        "1": {
                            "class_type": "CheckpointLoaderSimple",
                            "inputs": {"ckpt_name": "sd_xl_base_1.0.safetensors"},
                        }
                    }
                },
            }
            result = handler.handler(job)

        self.assertNotIn("error", result)
        self.assertNotIn("images", result)
        self.assertEqual(len(result["videos"]), 1)
        self.assertEqual(result["videos"][0]["filename"], "clip_00001_.mp4")
        self.assertEqual(result["videos"][0]["type"], "base64")
        self.assertEqual(base64.b64decode(result["videos"][0]["data"]), b"vid")
        self.assertNotIn("images", result["videos"][0])


class TestHealthCheck(unittest.TestCase):
    """A health_check input answers from /system_stats instead of a workflow."""

    def test_validate_input_accepts_health_check(self):
        validated, error = handler.validate_input({"health_check": True})
        self.assertIsNone(error)
        self.assertEqual(validated, {"health_check": True})

    @patch("handler.get_available_models", return_value={"vae": ["a.safetensors"]})
    @patch("handler.check_server", return_value=True)
    @patch("handler.requests.get")
    def test_handler_reports_comfyui_status(self, mock_get, _check_server, _models):
        mock_response = _mock_object_info_response({"system": {"os": "posix"}})
        mock_get.return_value = mock_response
        result = handler.handler({"id": "job-hc", "input": {"health_check": True}})
        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["comfyui"], {"system": {"os": "posix"}})
        self.assertEqual(result["models"], {"vae": ["a.safetensors"]})
        self.assertIn("/system_stats", mock_get.call_args[0][0])

    @patch("handler.check_server", return_value=True)
    @patch("handler.requests.get")
    def test_handler_reports_unavailable(self, mock_get, _check_server):
        mock_get.side_effect = handler.requests.RequestException("boom")
        result = handler.handler({"id": "job-hc", "input": {"health_check": True}})
        self.assertEqual(result["status"], "unavailable")

    @patch("handler.requests.get")
    @patch("handler.check_server", return_value=False)
    def test_handler_waits_for_a_booting_comfyui(self, mock_check, mock_get):
        result = handler.handler({"id": "job-hc", "input": {"health_check": True}})
        self.assertEqual(result["status"], "unavailable")
        mock_get.assert_not_called()


if __name__ == "__main__":
    unittest.main()
