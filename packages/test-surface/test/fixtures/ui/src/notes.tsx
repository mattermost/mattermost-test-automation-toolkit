import React from 'react';

// two pages whose elements share the scope `note`
export function ChannelNote() {
    return <p data-testid='note.channel--text'>{'channel'}</p>;
}

export function HelpNote() {
    return <p data-testid='note.help--text'>{'help'}</p>;
}
