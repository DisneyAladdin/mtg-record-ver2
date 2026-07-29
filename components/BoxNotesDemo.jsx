"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import { Icon, BoxNotesLogo, AiButton } from "./Icons";

function NavItem({ icon: IconComponent, label, active }) {
  return (
    <>
      <button
        className={`w-12 h-12 flex flex-col items-center justify-center gap-0.5 rounded-lg ${
          active ? "bg-[#f2f7fd]" : "hover:bg-[#f4f4f4]"
        }`}
      >
        <IconComponent size={20} color={active ? "#0061d5" : "#909090"} />
      </button>
      <span
        className={`text-[10px] leading-none ${
          active ? "text-[#0061d5] font-bold" : "text-[#909090]"
        } mb-2`}
      >
        {label}
      </span>
    </>
  );
}

function ToolbarBtn({ icon: IconComponent, size }) {
  return (
    <button className="w-8 h-8 flex items-center justify-center rounded hover:bg-[#f4f4f4]">
      <IconComponent size={size || 20} />
    </button>
  );
}

export default function BoxNotesDemo() {
  const [title, setTitle] = useState("");
  const [isRecording, setIsRecording] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [interimText, setInterimText] = useState("");
  const [transcript, setTranscript] = useState([]);
  const [minutes, setMinutes] = useState({ agenda: [], decisions: [], actionItems: [] });
  const [helpfulInfo, setHelpfulInfo] = useState([]);
  const [supportsSpeech, setSupportsSpeech] = useState(true);
  const [errorNote, setErrorNote] = useState("");

  // Box AI へは常に「最新の議事録 + 最新のお役立ち情報」を渡して差分更新させるため、
  // stateと同じ値をrefにも持たせて、コールバックから同期的に読めるようにする。
  const minutesRef = useRef({ agenda: [], decisions: [], actionItems: [] });
  const helpfulInfoRef = useRef([]);

  const recognitionRef = useRef(null);
  const bufferRef = useRef("");
  const debounceRef = useRef(null);
  const processingRef = useRef(false);
  const shouldRestartRef = useRef(false);
  const transcriptEndRef = useRef(null);

  const hasContent = transcript.length > 0;

  const flushToLLM = useCallback(() => {
    if (processingRef.current) return;
    const textToSend = bufferRef.current.trim();
    if (!textToSend) return;
    bufferRef.current = "";
    processingRef.current = true;
    setIsProcessing(true);
    setErrorNote("");

    fetch("/api/minutes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        currentMinutes: minutesRef.current,
        currentHelpfulInfo: helpfulInfoRef.current,
        newTranscript: textToSend,
      }),
    })
      .then((r) => r.json())
      .then((data) => {
        if (data.error) throw new Error(data.error);
        // 要約とお役立ち情報はレスポンス上で分かれているので、そのまま別々のstateへ
        minutesRef.current = data.minutes;
        setMinutes(data.minutes);
        helpfulInfoRef.current = data.helpfulInfo || [];
        setHelpfulInfo(data.helpfulInfo || []);
      })
      .catch((err) => {
        console.error(err);
        setErrorNote("Failed to update the minutes: " + err.message);
      })
      .finally(() => {
        processingRef.current = false;
        setIsProcessing(false);
        if (bufferRef.current.trim()) flushToLLM();
      });
  }, []);

  const queueForMinutes = useCallback(
    (text) => {
      bufferRef.current += (bufferRef.current ? " " : "") + text;
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => flushToLLM(), 1200);
    },
    [flushToLLM]
  );

  useEffect(() => {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      setSupportsSpeech(false);
      return;
    }
    const recognition = new SR();
    recognition.lang = "en-US";
    recognition.continuous = true;
    recognition.interimResults = true;

    recognition.onresult = (event) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        if (res.isFinal) {
          const finalText = res[0].transcript.trim();
          if (finalText) {
            setTranscript((prev) => [...prev, { text: finalText, ts: Date.now() }]);
            queueForMinutes(finalText);
          }
        } else {
          interim += res[0].transcript;
        }
      }
      setInterimText(interim);
    };
    recognition.onerror = (e) => setErrorNote(`Speech recognition error: ${e.error}`);
    recognition.onend = () => {
      if (shouldRestartRef.current) {
        try {
          recognition.start();
        } catch (e) {}
      }
    };
    recognitionRef.current = recognition;
    return () => {
      shouldRestartRef.current = false;
      recognition.stop();
    };
  }, [queueForMinutes]);

  useEffect(() => {
    if (transcriptEndRef.current) {
      transcriptEndRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [transcript, interimText]);

  const startRecording = () => {
    setErrorNote("");
    if (!recognitionRef.current) return;
    shouldRestartRef.current = true;
    try {
      recognitionRef.current.start();
    } catch (e) {}
    setIsRecording(true);
  };

  const stopRecording = () => {
    shouldRestartRef.current = false;
    if (recognitionRef.current) recognitionRef.current.stop();
    setIsRecording(false);
    setInterimText("");
  };

  return (
    <div className="w-full max-w-6xl mx-auto h-[min(720px,88vh)] bg-white flex border border-[#d3d3d3] rounded-lg overflow-hidden shadow-xs text-sm">
      {/* left nav (source-list) */}
      <div className="w-16 border-r border-[#e8e8e8] flex flex-col items-center pt-3 shrink-0 bg-white">
        <button className="w-10 h-10 rounded-lg flex items-center justify-center mb-4 hover:bg-[#f4f4f4]">
          <BoxNotesLogo size={60} />
        </button>
        <NavItem icon={Icon.plus} label="New" active={false} />
        <NavItem icon={Icon.search} label="Search" active={false} />
        <NavItem icon={Icon.inbox} label="Inbox" active={true} />
        <NavItem icon={Icon.clock} label="Recent" active={false} />
        <NavItem icon={Icon.favorites} label="Favorite" active={false} />
        <div className="flex-1" />
        <button className="w-10 h-10 mb-4 flex items-center justify-center rounded-lg hover:bg-[#f4f4f4]">
          <Icon.settings size={20} />
        </button>
      </div>

      {/* note list */}
      <div className="w-64 border-r border-[#e8e8e8] flex flex-col shrink-0 bg-white">
        <div className="px-4 py-4 text-base font-bold text-[#222222]">Inbox</div>
        <div className="mx-2 rounded-lg bg-[#f2f7fd] px-3 py-2.5 cursor-default">
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold text-[#222222] text-[13px] truncate">
              {title || "Untitled Note"}
            </span>
            <Icon.smallStar size={13} />
          </div>
          <div className="text-[11px] text-[#6f6f6f] mt-0.5">
            {isRecording ? "recording now" : "Just edited by me"}
          </div>
          <div className="flex items-center gap-1 text-[11px] text-[#6f6f6f] mt-1">
            <Icon.folderSmall size={11} />
            My Box Notes
          </div>
        </div>
      </div>

      {/* editor */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* toolbar */}
        <div className="flex items-center px-4 h-14 border-b border-[#e8e8e8] shrink-0">
          <div className="toolbar-scroll flex items-center gap-0.5 overflow-x-auto flex-1 min-w-0">
            <ToolbarBtn icon={Icon.sidebarToggle} />
            <ToolbarBtn icon={Icon.expand} />
            <ToolbarBtn icon={Icon.undo} />
            <div className="w-px h-6 bg-[#e8e8e8] mx-2" />
            <button className="flex items-center gap-1 px-2 h-8 rounded text-[#222222] hover:bg-[#f4f4f4] text-[18px]">
              T <Icon.chevronDown />
            </button>
            <div className="w-px h-6 bg-[#e8e8e8] mx-2" />
            <ToolbarBtn icon={Icon.bold} />
            <ToolbarBtn icon={Icon.italic} />
            <ToolbarBtn icon={Icon.underline} />
            <ToolbarBtn icon={Icon.strike} />
            <ToolbarBtn icon={Icon.inlineCode} />
            <button className="flex items-center gap-1 px-2 h-8 rounded text-[#222222] hover:bg-[#f4f4f4] text-[13px]">
              12 <Icon.chevronDown />
            </button>
            <div className="w-px h-6 bg-[#e8e8e8] mx-2" />
            <ToolbarBtn icon={Icon.colorA} />
            <ToolbarBtn icon={Icon.checklist} />
            <ToolbarBtn icon={Icon.numbered} />
            <ToolbarBtn icon={Icon.bullet} />
            <div className="w-px h-6 bg-[#e8e8e8] mx-2" />
            <ToolbarBtn icon={Icon.align} />
            <ToolbarBtn icon={Icon.table} />
            <ToolbarBtn icon={Icon.insertMedia} />
          </div>
          <div className="flex items-center gap-2 shrink-0 pl-3 ml-1 border-l border-[#e8e8e8]">
            <button className="w-8 h-8 flex items-center justify-center rounded hover:bg-[#f4f4f4] shrink-0">
              <Icon.dots />
            </button>
            <button className="w-8 h-8 flex items-center justify-center rounded hover:bg-[#f4f4f4] shrink-0">
              <Icon.comment />
            </button>
            <div className="shrink-0">
              <AiButton size={36} processing={isProcessing} />
            </div>
            {isRecording ? (
              <button
                onClick={stopRecording}
                className="flex items-center gap-1.5 bg-[#e0393f] hover:bg-[#c62f34] text-white text-[13px] font-bold pl-3 pr-3.5 h-9 rounded-md transition-colors rec-pulse shrink-0 whitespace-nowrap"
              >
                Stop
              </button>
            ) : (
              <button
                onClick={startRecording}
                disabled={!supportsSpeech}
                className="flex items-center gap-1.5 bg-[#0061d5] hover:bg-[#0057c0] disabled:bg-[#d3d3d3] text-white text-[13px] font-bold pl-3 pr-3.5 h-9 rounded-md transition-colors shrink-0 whitespace-nowrap"
              >
                Record Now <Icon.share size={16} />
              </button>
            )}
          </div>
        </div>

        {!supportsSpeech && (
          <div className="flex items-center gap-2 px-6 py-1.5 bg-[#faeeda] text-[#633806] text-xs">
            This browser does not support speech recognition. Chrome is recommended.
          </div>
        )}
        {errorNote && (
          <div className="flex items-center gap-2 px-6 py-1.5 bg-[#faeeda] text-[#633806] text-xs">
            {errorNote}
          </div>
        )}

        {/* document body */}
        <div className="flex-1 flex min-h-0 overflow-hidden">
          <div className="flex-1 overflow-y-auto px-20 py-9">
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Add title"
              maxLength={255}
              className="w-full text-[36px] font-bold text-[#222222] border-none outline-none bg-transparent mb-6"
            />

            {!hasContent ? (
              <div className="flex gap-3">
                <AiButton size={28} />
                <div className="flex-1 pt-0.5">
                  <p className="text-[#909090] mb-3">
                    Please enter a value or select one of the options below
                  </p>
                  <div className="space-y-0.5 -ml-1">
                    <button
                      onClick={startRecording}
                      className="w-full flex items-center gap-2.5 px-2 py-1.5 rounded-md hover:bg-[#f4f4f4] text-left text-[#222222]"
                    >
                      <Icon.agenda /> Meeting record
                    </button>
                    <div className="w-full flex items-center gap-2.5 px-2 py-1.5 rounded-md text-[#222222] cursor-default">
                      <Icon.announce /> Notification
                    </div>
                    <div className="w-full flex items-center gap-2.5 px-2 py-1.5 rounded-md text-[#222222] cursor-default">
                      <Icon.email /> E-mail draft
                    </div>
                    <div className="w-full flex items-center gap-2.5 px-2 py-1.5 rounded-md text-[#222222] cursor-default">
                      <Icon.idea /> Idea
                    </div>
                    <div className="w-full flex items-center gap-2.5 px-2 py-1.5 rounded-md text-[#222222] cursor-default">
                      <Icon.inlineCode size={18} color="#909090" /> Code
                    </div>
                    <div className="w-full flex items-center gap-2.5 px-2 py-1.5 rounded-md text-[#222222] cursor-default">
                      <Icon.table size={18} /> Table
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-7 max-w-2xl">
                <section>
                  <h2 className="text-base font-bold text-[#222222] mb-2.5">Topic</h2>
                  {minutes.agenda.length === 0 ? (
                    <p className="text-[#909090] text-sm">Topics will appear here as people speak</p>
                  ) : (
                    <ul className="space-y-2.5">
                      {minutes.agenda.map((item, i) => (
                        <li key={i}>
                          <div className="text-[#222222]">{item.topic}</div>
                          <div className="text-[#6f6f6f] text-xs mt-0.5">{item.summary}</div>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
                <section>
                  <h2 className="text-base font-bold text-[#222222] mb-2.5">Decisions</h2>
                  {minutes.decisions.length === 0 ? (
                    <p className="text-[#909090] text-sm">No decisions yet</p>
                  ) : (
                    <ul className="space-y-1.5 list-disc pl-5">
                      {minutes.decisions.map((d, i) => (
                        <li key={i} className="text-[#222222]">
                          {d}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
                <section>
                  <h2 className="text-base font-bold text-[#222222] mb-2.5">Action Items</h2>
                  {minutes.actionItems.length === 0 ? (
                    <p className="text-[#909090] text-sm">No action items yet</p>
                  ) : (
                    <ul className="space-y-1.5">
                      {minutes.actionItems.map((a, i) => (
                        <li key={i} className="flex items-center gap-2 text-[#222222]">
                          <span className="w-3.5 h-3.5 rounded border border-[#bcbcbc] shrink-0" />
                          {a.task}
                          <span className="text-[#0061d5] bg-[#f2f7fd] px-1.5 py-0.5 rounded text-xs shrink-0">
                            {a.owner || "Unassigned"}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </div>
            )}
          </div>

          {/* side panel: 文字起こし(上) と お役立ち情報(下) */}
          <div className="w-80 border-l border-[#e8e8e8] flex flex-col shrink-0 bg-[#fbfbfb]">
            {/* transcript */}
            <div className="flex-1 flex flex-col min-h-0">
              <div className="px-4 py-3 border-b border-[#e8e8e8] flex items-center gap-1.5 text-base font-bold text-[#6f6f6f]">
                <AiButton size={30} /> LiveNote
              </div>
              <div className="flex-1 overflow-y-auto px-4 py-3 space-y-2">
                {transcript.map((t, i) => (
                  <p key={i} className="text-[#4e4e4e] text-xs leading-relaxed">
                    {t.text}
                  </p>
                ))}
                {interimText && (
                  <p className="text-[#909090] text-xs italic leading-relaxed">{interimText}</p>
                )}
                <div ref={transcriptEndRef} />
              </div>
            </div>

            {/* helpful info (要約とは別枠。Box AI が会話に関連する参考情報を提示する) */}
            <div className="flex flex-col min-h-0 h-[45%] border-t border-[#e8e8e8] bg-white">
              <div className="px-4 py-3 border-b border-[#e8e8e8] flex items-center gap-1.5 text-base font-bold text-[#6f6f6f] shrink-0">
                <span className="text-[24px] leading-none" role="img" aria-label="Tips">
                  💡
                </span>{" "}
                Tips
              </div>
              <div className="flex-1 overflow-y-auto px-3 py-3 space-y-2">
                {helpfulInfo.length === 0 ? (
                  <p className="px-1 text-[#909090] text-xs leading-relaxed">
                    Tips related to the conversation will be displayed here.
                  </p>
                ) : (
                  helpfulInfo.map((info, i) => (
                    <div
                      key={i}
                      className="rounded-md border border-[#e8e8e8] px-3 py-2.5 hover:border-[#bcbcbc] transition-colors"
                    >
                      <div className="text-[#222222] font-bold text-xs leading-snug break-words">
                        {info.title}
                      </div>
                      {info.detail && (
                        <p className="text-[#6f6f6f] text-[11px] leading-relaxed mt-1">
                          {info.detail}
                        </p>
                      )}
                      <div className="flex items-center gap-1 mt-1.5">
                        {/* リンクのラベルは実際のBoxファイル名。見出し(AIの言葉)をリンクにすると
                            リンク先と表示テキストがずれていても気づけないため。 */}
                        {info.url ? (
                          <a
                            href={info.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={info.fileName}
                            className="flex items-center gap-1 min-w-0 text-[10px] text-[#0061d5] bg-[#f2f7fd] px-1.5 py-0.5 rounded hover:underline"
                          >
                            <Icon.folderSmall size={10} />
                            <span className="truncate">{info.fileName}</span>
                          </a>
                        ) : (
                          <span className="text-[10px] text-[#6f6f6f] bg-[#f4f4f4] px-1.5 py-0.5 rounded">
                            Box AI reference info
                          </span>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
